import { describe, expect, it } from 'vitest';
import { type Clock, DailyCapExceededError, ProviderRateLimiter } from './rate-limiter.js';

function createFakeClock(startMs = 0): Clock & { advance: (ms: number) => void; sleeps: number[] } {
  let nowMs = startMs;
  const sleeps: number[] = [];
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    advance: (ms: number) => {
      nowMs += ms;
    },
    sleeps,
  };
}

describe('ProviderRateLimiter', () => {
  it('queues bursts by sleeping for refill instead of dropping requests', async () => {
    const clock = createFakeClock();
    const limiter = new ProviderRateLimiter('groq', { rpm: 60 }, clock);

    // Exhaust initial 60 tokens
    for (let i = 0; i < 60; i += 1) {
      await limiter.acquire();
    }
    expect(clock.sleeps).toHaveLength(0);

    // 61st call must wait ~1000ms (1 token at 60 RPM)
    await limiter.acquire();
    expect(clock.sleeps).toEqual([1000]);
  });

  it('blocks with DailyCapExceededError until the daily window resets', async () => {
    const clock = createFakeClock(0);
    const limiter = new ProviderRateLimiter('openrouter', { rpm: 100, rpd: 2, tpd: 100 }, clock);

    await limiter.acquire(40);
    await limiter.acquire(40);

    await expect(limiter.acquire(10)).rejects.toBeInstanceOf(DailyCapExceededError);

    // Advance 24h to next UTC day
    clock.advance(86_400_000);
    await expect(limiter.acquire(50)).resolves.toBeUndefined();
    expect(limiter.getRemainingBudget().remainingRpd).toBe(1);
  });

  it('limits two providers independently', async () => {
    const clock = createFakeClock();
    const limA = new ProviderRateLimiter('a', { rpm: 2 }, clock);
    const limB = new ProviderRateLimiter('b', { rpm: 2 }, clock);

    await limA.acquire();
    await limA.acquire();
    await expect(limB.acquire()).resolves.toBeUndefined();
    expect(clock.sleeps).toHaveLength(0);
  });

  it('maintains accuracy with no drift over 1,000 simulated calls', async () => {
    const clock = createFakeClock();
    const limiter = new ProviderRateLimiter('nvidia', { rpm: 40 }, clock);

    for (let i = 0; i < 1000; i += 1) {
      await limiter.acquire();
    }

    // 40 initial tokens + 960 refilled tokens at 40/min = 24 minutes = 1,440,000 ms
    expect(clock.now()).toBe(1_440_000);
  });
});
