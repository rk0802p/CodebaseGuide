import { AppError } from '../errors.js';

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Aborted'));
        return;
      }
      const timer = setTimeout(
        () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        Math.max(0, ms),
      );
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('Aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

export interface RateLimitConfig {
  readonly rpm: number;
  readonly rpd?: number | null;
  readonly tpd?: number | null;
}

export interface RateLimitBudget {
  readonly rpmTokens: number;
  readonly rpmCapacity: number;
  readonly remainingRpd: number;
  readonly remainingTpd: number;
}

/**
 * Thrown when a provider's daily request or token cap is exhausted.
 */
export class DailyCapExceededError extends AppError {
  public readonly provider: string;
  public readonly resetInMs: number;

  public constructor(provider: string, reason: string, resetInMs: number) {
    super('DAILY_CAP_EXCEEDED', `Provider "${provider}" daily cap exceeded: ${reason}`);
    this.provider = provider;
    this.resetInMs = resetInMs;
  }
}

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

/**
 * Token-bucket + daily-cap rate limiter for a single LLM provider.
 * Uses a promise chain to serialize `acquire()` calls so concurrent bursts queue cleanly.
 */
export class ProviderRateLimiter {
  public readonly provider: string;
  private readonly config: RateLimitConfig;
  private readonly clock: Clock;
  private rpmTokens: number;
  private lastRefillMs: number;
  private dayIndex: number;
  private dailyRequests = 0;
  private dailyTokens = 0;
  private queueTail: Promise<void> = Promise.resolve();

  /**
   * Creates a rate limiter for a provider.
   *
   * @param provider - Provider identifier.
   * @param config - Per-minute and optional daily limits.
   * @param clock - Injectable clock (defaults to `systemClock`).
   */
  public constructor(provider: string, config: RateLimitConfig, clock: Clock = systemClock) {
    this.provider = provider;
    this.config = config;
    this.clock = clock;
    this.rpmTokens = Number.isFinite(config.rpm) ? config.rpm : Number.POSITIVE_INFINITY;
    this.lastRefillMs = clock.now();
    this.dayIndex = Math.floor(this.lastRefillMs / MS_PER_DAY);
  }

  private syncState(): void {
    const now = this.clock.now();
    const currentDay = Math.floor(now / MS_PER_DAY);
    if (currentDay > this.dayIndex) {
      this.dayIndex = currentDay;
      this.dailyRequests = 0;
      this.dailyTokens = 0;
    }

    if (Number.isFinite(this.config.rpm) && now > this.lastRefillMs) {
      const elapsedMs = now - this.lastRefillMs;
      const added = (elapsedMs * this.config.rpm) / MS_PER_MINUTE;
      this.rpmTokens = Math.min(this.config.rpm, this.rpmTokens + added);
      this.lastRefillMs = now;
    }
  }

  /**
   * Returns a snapshot of the remaining RPM and daily request/token budgets.
   */
  public getRemainingBudget(): RateLimitBudget {
    this.syncState();
    return {
      rpmTokens: this.rpmTokens,
      rpmCapacity: this.config.rpm,
      remainingRpd:
        this.config.rpd != null
          ? Math.max(0, this.config.rpd - this.dailyRequests)
          : Number.POSITIVE_INFINITY,
      remainingTpd:
        this.config.tpd != null
          ? Math.max(0, this.config.tpd - this.dailyTokens)
          : Number.POSITIVE_INFINITY,
    };
  }

  /**
   * Acquires permission for one request (and `estimatedTokens`), waiting for RPM refill
   * if needed, or throwing `DailyCapExceededError` if a daily cap is exhausted.
   *
   * @param estimatedTokens - Estimated prompt+completion tokens for daily token cap checks.
   * @param signal - Optional abort signal while queued.
   */
  public async acquire(estimatedTokens = 0, signal?: AbortSignal): Promise<void> {
    const run = this.queueTail.then(async () => {
      this.syncState();

      const now = this.clock.now();
      const nextDayMs = (this.dayIndex + 1) * MS_PER_DAY;
      const resetInMs = Math.max(0, nextDayMs - now);

      if (this.config.rpd != null && this.dailyRequests + 1 > this.config.rpd) {
        throw new DailyCapExceededError(
          this.provider,
          `requests/day (${this.config.rpd}) reached`,
          resetInMs,
        );
      }

      if (this.config.tpd != null && this.dailyTokens + estimatedTokens > this.config.tpd) {
        throw new DailyCapExceededError(
          this.provider,
          `tokens/day (${this.config.tpd}) reached`,
          resetInMs,
        );
      }

      if (Number.isFinite(this.config.rpm) && this.rpmTokens < 1) {
        const deficit = 1 - this.rpmTokens;
        const waitMs = Math.ceil((deficit * MS_PER_MINUTE) / this.config.rpm);
        await this.clock.sleep(waitMs, signal);
        this.syncState();
      }

      if (Number.isFinite(this.config.rpm)) {
        this.rpmTokens = Math.max(0, this.rpmTokens - 1);
      }
      this.dailyRequests += 1;
      this.dailyTokens += Math.max(0, estimatedTokens);
    });

    this.queueTail = run.catch(() => undefined);
    return run;
  }

  /**
   * Adjusts daily token usage after a call completes with actual token counts.
   *
   * @param deltaTokens - Difference `(actualTokens - estimatedTokens)`.
   */
  public adjustTokens(deltaTokens: number): void {
    this.syncState();
    this.dailyTokens = Math.max(0, this.dailyTokens + deltaTokens);
  }
}
