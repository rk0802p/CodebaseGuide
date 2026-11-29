import { type Clock, systemClock } from './rate-limiter.js';
import { type LlmChatRequest, type LlmChatResponse, type LlmClient, LlmError } from './types.js';

export interface RetryPolicyOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterFactor?: number;
  readonly random?: () => number;
  readonly clock?: Clock;
}

/**
 * Wraps an `LlmClient` with exponential backoff + jitter for transient `LlmError`s
 * (`rate_limit`, `server`, `timeout`), honoring `Retry-After` headers.
 */
export class RetryingLlmClient implements LlmClient {
  private readonly inner: LlmClient;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterFactor: number;
  private readonly random: () => number;
  private readonly clock: Clock;

  /**
   * Creates a retrying wrapper around an `LlmClient`.
   *
   * @param inner - Underlying `LlmClient`.
   * @param options - Retry limits, backoff parameters, and injectable clock/RNG.
   */
  public constructor(inner: LlmClient, options: RetryPolicyOptions = {}) {
    this.inner = inner;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.baseDelayMs = Math.max(0, options.baseDelayMs ?? 500);
    this.maxDelayMs = Math.max(this.baseDelayMs, options.maxDelayMs ?? 30_000);
    this.jitterFactor = Math.min(1, Math.max(0, options.jitterFactor ?? 0.2));
    this.random = options.random ?? Math.random;
    this.clock = options.clock ?? systemClock;
  }

  /**
   * Executes `chat` with retries on retryable `LlmError`s up to `maxAttempts`.
   *
   * @param request - Chat completion request.
   * @returns `LlmChatResponse` from the first successful attempt.
   * @throws {LlmError} Immediately on `auth`/`bad_request`, or after `maxAttempts` exhausted.
   */
  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        return await this.inner.chat(request);
      } catch (err) {
        lastError = err;
        if (!(err instanceof LlmError) || !err.isRetryable() || attempt === this.maxAttempts) {
          throw err;
        }

        const delayMs = this.computeDelayMs(attempt, err.retryAfterMs);
        await this.clock.sleep(delayMs, request.signal);
      }
    }

    throw lastError;
  }

  private computeDelayMs(attempt: number, retryAfterMs: number | undefined): number {
    if (retryAfterMs !== undefined && retryAfterMs >= 0) {
      return Math.min(this.maxDelayMs, retryAfterMs);
    }
    const exp = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    const jitterSpan = exp * this.jitterFactor;
    const offset = (this.random() * 2 - 1) * jitterSpan;
    return Math.max(0, Math.round(exp + offset));
  }
}
