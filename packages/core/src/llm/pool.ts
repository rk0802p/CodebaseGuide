import type { Logger } from '../logger.js';
import { AllProvidersFailedError, type FallbackProviderTarget } from './fallback.js';
import { type Clock, ProviderRateLimiter, systemClock } from './rate-limiter.js';
import { type ModelPool, estimateRequestTokens } from './registry.js';
import { type LlmChatRequest, type LlmChatResponse, type LlmClient, LlmError } from './types.js';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly clock?: Clock;
}

/**
 * Per-provider circuit breaker that opens after `failureThreshold` consecutive
 * failures and allows a single half-open probe after `cooldownMs`.
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly clock: Clock;
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openUntilMs = 0;

  public constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1, options.cooldownMs ?? 30_000);
    this.clock = options.clock ?? systemClock;
  }

  /** Returns the current circuit state, transitioning `open -> half_open` when cooldown expires. */
  public getState(): CircuitState {
    if (this.state === 'open' && this.clock.now() >= this.openUntilMs) {
      this.state = 'half_open';
    }
    return this.state;
  }

  /** Returns `true` if a request is permitted right now (`closed` or `half_open`). */
  public allowRequest(): boolean {
    const current = this.getState();
    return current === 'closed' || current === 'half_open';
  }

  /** Records a successful call, closing the circuit and resetting failure counts. */
  public recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = 'closed';
    this.openUntilMs = 0;
  }

  /** Records a failure; opens the circuit if threshold is reached or a half-open probe fails. */
  public recordFailure(): void {
    const current = this.getState();
    if (current === 'half_open') {
      this.state = 'open';
      this.openUntilMs = this.clock.now() + this.cooldownMs;
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.openUntilMs = this.clock.now() + this.cooldownMs;
    }
  }
}

export interface PooledTarget extends FallbackProviderTarget {
  readonly limiter: ProviderRateLimiter;
  readonly breaker: CircuitBreaker;
}

export interface PooledLlmRouterOptions {
  readonly pool: ModelPool;
  readonly targets: readonly FallbackProviderTarget[];
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

/**
 * Capacity-aware LLM router that selects the healthy provider with the most
 * remaining RPM budget, enforces per-provider circuit breakers, and falls back
 * across remaining healthy providers on failure.
 */
export class PooledLlmRouter implements LlmClient {
  private readonly pool: ModelPool;
  private readonly targets: readonly PooledTarget[];
  private readonly logger: Logger | undefined;
  private readonly unavailableModels = new Set<string>();

  public constructor(options: PooledLlmRouterOptions) {
    this.pool = options.pool;
    this.logger = options.logger;
    const clock = options.clock ?? systemClock;
    this.targets = options.targets.map((t) => ({
      ...t,
      limiter:
        t.limiter ??
        new ProviderRateLimiter(
          t.entry.name,
          { rpm: t.entry.rpm, rpd: t.entry.rpd ?? null, tpd: t.entry.tpd ?? null },
          clock,
        ),
      breaker: new CircuitBreaker({
        ...(options.failureThreshold !== undefined
          ? { failureThreshold: options.failureThreshold }
          : {}),
        ...(options.cooldownMs !== undefined ? { cooldownMs: options.cooldownMs } : {}),
        clock,
      }),
    }));
  }

  /** Returns the circuit state for a named provider, or `undefined` if not in this pool. */
  public getCircuitState(providerName: string): CircuitState | undefined {
    return this.targets.find((t) => t.entry.name === providerName)?.breaker.getState();
  }

  /**
   * Routes a request to the healthy provider with the highest remaining capacity,
   * falling back to other healthy providers if a call fails.
   *
   * @param request - Chat completion request.
   * @returns Response from the selected succeeding provider.
   * @throws {AllProvidersFailedError} When no eligible healthy provider succeeds.
   */
  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const estimatedTokens = estimateRequestTokens(request);
    const errors: unknown[] = [];
    const tried = new Set<PooledTarget>();

    while (tried.size < this.targets.length) {
      const candidate = this.pickBestCandidate(estimatedTokens, tried);
      if (!candidate) {
        break;
      }
      tried.add(candidate);

      try {
        await candidate.limiter.acquire(estimatedTokens, request.signal);
        const response = await candidate.client.chat(request);
        const actualTokens = response.usage.inputTokens + response.usage.outputTokens;
        candidate.limiter.adjustTokens(actualTokens - estimatedTokens);
        candidate.breaker.recordSuccess();
        return response;
      } catch (err) {
        errors.push(err);
        if (err instanceof LlmError && err.kind === 'auth') {
          this.unavailableModels.add(`${candidate.entry.name}:${candidate.entry.model}`);
        } else {
          candidate.breaker.recordFailure();
        }

        if (this.logger) {
          this.logger.warn(
            {
              pool: this.pool,
              fromProvider: candidate.entry.name,
              fromModel: candidate.entry.model,
              circuitState: candidate.breaker.getState(),
              reason: err instanceof Error ? err.message : String(err),
            },
            'Pooled LLM provider failure; trying next candidate',
          );
        }
      }
    }

    throw new AllProvidersFailedError(this.pool, errors);
  }

  private pickBestCandidate(
    estimatedTokens: number,
    tried: ReadonlySet<PooledTarget>,
  ): PooledTarget | undefined {
    const eligible = this.targets.filter((t) => {
      if (tried.has(t)) return false;
      if (estimatedTokens > t.entry.maxContext) return false;
      if (this.unavailableModels.has(`${t.entry.name}:${t.entry.model}`)) return false;
      if (!t.breaker.allowRequest()) return false;
      const budget = t.limiter.getRemainingBudget();
      if (budget.remainingRpd <= 0 || budget.remainingTpd < estimatedTokens) return false;
      return true;
    });

    if (eligible.length === 0) {
      return undefined;
    }

    eligible.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    return eligible[0];
  }
}

function scoreCandidate(target: PooledTarget): number {
  const budget = target.limiter.getRemainingBudget();
  // Finite-RPM hosted providers with available tokens are ranked by remaining RPM tokens
  // so load spreads evenly; infinite-RPM local providers act as a steady fallback tier (-1).
  if (!Number.isFinite(budget.rpmTokens)) {
    return -1;
  }
  return budget.rpmTokens;
}
