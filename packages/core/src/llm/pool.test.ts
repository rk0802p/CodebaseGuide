import { describe, expect, it } from 'vitest';
import { FakeLlm } from './fake.js';
import { PooledLlmRouter } from './pool.js';
import { type Clock, ProviderRateLimiter } from './rate-limiter.js';
import type { ProviderEntry } from './registry.js';
import { LlmError } from './types.js';

function createFakeClock(startMs = 0): Clock & { advance: (ms: number) => void } {
  let now = startMs;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function makeEntry(overrides: Partial<ProviderEntry> & { name: string }): ProviderEntry {
  return {
    baseURL: 'https://example.com/v1',
    keyEnvVar: null,
    model: 'm',
    pools: ['bulk'],
    rpm: 30,
    rpd: null,
    tpd: null,
    maxContext: 32_000,
    jsonMode: false,
    privacy: 'hosted-free',
    ...overrides,
  };
}

const baseReq = {
  system: 'sys',
  messages: [{ role: 'user' as const, content: 'summarize file' }],
  maxTokens: 20,
  temperature: 0,
};

describe('PooledLlmRouter and CircuitBreaker', () => {
  it('spreads load across providers proportional to remaining RPM in a 1,000-call simulation', async () => {
    const clock = createFakeClock();
    const counts: Record<string, number> = { nvidia: 0, groq: 0, openrouter: 0 };

    const makeCountingFake = (name: string) => {
      const inner = new FakeLlm({ provider: name });
      return {
        chat: async (req: typeof baseReq) => {
          counts[name] = (counts[name] ?? 0) + 1;
          return inner.chat(req);
        },
      };
    };

    const router = new PooledLlmRouter({
      pool: 'bulk',
      clock,
      targets: [
        { entry: makeEntry({ name: 'nvidia', rpm: 40 }), client: makeCountingFake('nvidia') },
        { entry: makeEntry({ name: 'groq', rpm: 30 }), client: makeCountingFake('groq') },
        {
          entry: makeEntry({ name: 'openrouter', rpm: 30 }),
          client: makeCountingFake('openrouter'),
        },
      ],
    });

    for (let i = 0; i < 1000; i += 1) {
      await router.chat(baseReq);
    }

    expect((counts.nvidia ?? 0) + (counts.groq ?? 0) + (counts.openrouter ?? 0)).toBe(1000);
    // Load is spread across all three providers rather than hitting only provider #1
    expect(counts.nvidia).toBeGreaterThan(300);
    expect(counts.groq).toBeGreaterThan(250);
    expect(counts.openrouter).toBeGreaterThan(250);
  });

  it('opens circuit after N failures, skips while open, probes after cooldown, and recovers', async () => {
    const clock = createFakeClock();
    let failP1 = true;

    const p1 = {
      calls: 0,
      chat: async () => {
        p1.calls += 1;
        if (failP1) {
          throw new LlmError({ kind: 'server', message: '500 down' });
        }
        return {
          text: 'p1-recovered',
          usage: { inputTokens: 1, outputTokens: 1 },
          provider: 'p1',
          model: 'm',
        };
      },
    };
    const p2 = new FakeLlm({ provider: 'p2' });

    const router = new PooledLlmRouter({
      pool: 'bulk',
      clock,
      failureThreshold: 2,
      cooldownMs: 10_000,
      targets: [
        { entry: makeEntry({ name: 'p1', rpm: 60 }), client: p1 },
        { entry: makeEntry({ name: 'p2', rpm: 30 }), client: p2 },
      ],
    });

    // Two failures on p1 open its circuit (both fall back to p2)
    await router.chat(baseReq);
    await router.chat(baseReq);
    expect(router.getCircuitState('p1')).toBe('open');
    expect(p1.calls).toBe(2);

    // While open, p1 receives zero traffic
    await router.chat(baseReq);
    await router.chat(baseReq);
    expect(p1.calls).toBe(2);

    // Advance past cooldown -> half_open probe succeeds and closes circuit
    clock.advance(10_000);
    failP1 = false;
    expect(router.getCircuitState('p1')).toBe('half_open');
    const recovered = await router.chat(baseReq);
    expect(recovered.provider).toBe('p1');
    expect(router.getCircuitState('p1')).toBe('closed');
  });

  it('handles 2,000 bulk calls with injected 429s without exceeding any provider cap', async () => {
    const clock = createFakeClock();
    const callCounts: Record<string, number> = { nvidia: 0, groq: 0, ollama: 0 };
    const nvidiaLimiter = new ProviderRateLimiter('nvidia', { rpm: 40, rpd: 800 }, clock);
    const groqLimiter = new ProviderRateLimiter('groq', { rpm: 30, rpd: 700 }, clock);
    const ollamaLimiter = new ProviderRateLimiter(
      'ollama',
      { rpm: Number.POSITIVE_INFINITY },
      clock,
    );

    const makeFaulty = (name: string, inject429Every: number) => ({
      chat: async () => {
        callCounts[name] = (callCounts[name] ?? 0) + 1;
        if (inject429Every > 0 && (callCounts[name] ?? 0) % inject429Every === 0) {
          throw new LlmError({ kind: 'rate_limit', message: '429 injected' });
        }
        return {
          text: `ok-${name}`,
          usage: { inputTokens: 5, outputTokens: 5 },
          provider: name,
          model: 'm',
        };
      },
    });

    const router = new PooledLlmRouter({
      pool: 'bulk',
      clock,
      failureThreshold: 3,
      cooldownMs: 5_000,
      targets: [
        {
          entry: makeEntry({ name: 'nvidia', rpm: 40, rpd: 800 }),
          client: makeFaulty('nvidia', 25),
          limiter: nvidiaLimiter,
        },
        {
          entry: makeEntry({ name: 'groq', rpm: 30, rpd: 700 }),
          client: makeFaulty('groq', 20),
          limiter: groqLimiter,
        },
        {
          entry: makeEntry({ name: 'ollama', rpm: Number.POSITIVE_INFINITY, privacy: 'local' }),
          client: makeFaulty('ollama', 0),
          limiter: ollamaLimiter,
        },
      ],
    });

    for (let i = 0; i < 2000; i += 1) {
      await router.chat(baseReq);
    }

    expect(callCounts.nvidia).toBeLessThanOrEqual(800);
    expect(callCounts.groq).toBeLessThanOrEqual(700);
    expect(callCounts.ollama ?? 0).toBeGreaterThan(0);
  });
});
