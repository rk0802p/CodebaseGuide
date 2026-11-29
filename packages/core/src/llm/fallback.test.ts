import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../logger.js';
import { FakeLlm } from './fake.js';
import { AllProvidersFailedError, FallbackLlmChain } from './fallback.js';
import { ProviderRateLimiter } from './rate-limiter.js';
import type { ProviderEntry } from './registry.js';
import { LlmError } from './types.js';

function makeEntry(overrides: Partial<ProviderEntry> & { name: string }): ProviderEntry {
  return {
    baseURL: 'https://example.com/v1',
    keyEnvVar: null,
    model: 'model-a',
    pools: ['bulk'],
    rpm: 60,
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
  messages: [{ role: 'user' as const, content: 'hello' }],
  maxTokens: 20,
  temperature: 0,
};

describe('FallbackLlmChain', () => {
  it('hops to the next provider on failure and logs the hop', async () => {
    const logs: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        logs.push(chunk.toString());
        cb();
      },
    });
    const logger = createLogger({ level: 'warn', destination: stream });

    const p1 = new FakeLlm({
      provider: 'p1',
      scripted: [{ kind: 'error', error: new LlmError({ kind: 'server', message: 'down' }) }],
    });
    const p2 = new FakeLlm({
      provider: 'p2',
      scripted: [{ kind: 'response', text: 'from-p2' }],
    });

    const chain = new FallbackLlmChain({
      pool: 'bulk',
      logger,
      targets: [
        { entry: makeEntry({ name: 'p1' }), client: p1 },
        { entry: makeEntry({ name: 'p2' }), client: p2 },
      ],
    });

    const res = await chain.chat(baseReq);
    expect(res.text).toBe('from-p2');
    expect(res.provider).toBe('p2');
    expect(logs.join('')).toContain('LLM provider hop');
    expect(logs.join('')).toContain('"fromProvider":"p1"');
    expect(logs.join('')).toContain('"toProvider":"p2"');
  });

  it('skips cap-exhausted providers and throws AllProvidersFailedError when all fail', async () => {
    const limiter1 = new ProviderRateLimiter('p1', { rpm: 60, rpd: 0 });
    const p1 = new FakeLlm({ provider: 'p1' });
    const p2 = new FakeLlm({
      provider: 'p2',
      scripted: [{ kind: 'error', error: new LlmError({ kind: 'rate_limit', message: '429' }) }],
    });
    const p3 = new FakeLlm({
      provider: 'p3',
      scripted: [{ kind: 'error', error: new LlmError({ kind: 'timeout', message: 'timeout' }) }],
    });

    const chain = new FallbackLlmChain({
      pool: 'bulk',
      targets: [
        { entry: makeEntry({ name: 'p1' }), client: p1, limiter: limiter1 },
        { entry: makeEntry({ name: 'p2' }), client: p2 },
        { entry: makeEntry({ name: 'p3' }), client: p3 },
      ],
    });

    await expect(chain.chat(baseReq)).rejects.toBeInstanceOf(AllProvidersFailedError);
    // p1 was skipped by limiter before calling client.chat
    expect(p1.callCount).toBe(0);
    expect(p2.callCount).toBe(1);
    expect(p3.callCount).toBe(1);
  });

  it('marks only the failing model unavailable on auth error, not the whole provider', async () => {
    const gated = new FakeLlm({
      provider: 'nvidia',
      model: 'gated-model',
      scripted: [{ kind: 'error', error: new LlmError({ kind: 'auth', message: '403 gated' }) }],
    });
    const open = new FakeLlm({
      provider: 'nvidia',
      model: 'open-model',
      scripted: [{ kind: 'response', text: 'ok-from-open-model' }],
    });

    const chain = new FallbackLlmChain({
      pool: 'bulk',
      targets: [
        { entry: makeEntry({ name: 'nvidia', model: 'gated-model' }), client: gated },
        { entry: makeEntry({ name: 'nvidia', model: 'open-model' }), client: open },
      ],
    });

    const res = await chain.chat(baseReq);
    expect(res.text).toBe('ok-from-open-model');
    expect(chain.isModelUnavailable('nvidia', 'gated-model')).toBe(true);
    expect(chain.isModelUnavailable('nvidia', 'open-model')).toBe(false);

    // Subsequent call skips gated-model without calling it again
    await chain.chat(baseReq);
    expect(gated.callCount).toBe(1);
    expect(open.callCount).toBe(2);
  });
});
