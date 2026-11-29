import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';
import { DailyCapExceededError, type ProviderRateLimiter } from './rate-limiter.js';
import { type ModelPool, type ProviderEntry, estimateRequestTokens } from './registry.js';
import { type LlmChatRequest, type LlmChatResponse, type LlmClient, LlmError } from './types.js';

/**
 * Thrown when every eligible provider in a pool fails or is unavailable.
 */
export class AllProvidersFailedError extends AppError {
  public readonly pool: ModelPool;
  public readonly errors: readonly unknown[];

  public constructor(pool: ModelPool, errors: readonly unknown[]) {
    super(
      'ALL_PROVIDERS_FAILED',
      `All providers failed for pool "${pool}" (${errors.length} attempt(s))`,
    );
    this.pool = pool;
    this.errors = errors;
  }
}

export interface FallbackProviderTarget {
  readonly entry: ProviderEntry;
  readonly client: LlmClient;
  readonly limiter?: ProviderRateLimiter;
}

export interface FallbackChainOptions {
  readonly pool: ModelPool;
  readonly targets: readonly FallbackProviderTarget[];
  readonly logger?: Logger;
}

/**
 * Executes LLM requests across an ordered list of provider targets, hopping on
 * transient failures, daily-cap exhaustion, or model-level auth errors.
 */
export class FallbackLlmChain implements LlmClient {
  private readonly pool: ModelPool;
  private readonly targets: readonly FallbackProviderTarget[];
  private readonly logger: Logger | undefined;
  private readonly unavailableModels = new Set<string>();

  /**
   * Creates an ordered fallback chain for a specific model pool.
   *
   * @param options - Pool name, ordered provider targets, and optional logger for hops.
   */
  public constructor(options: FallbackChainOptions) {
    this.pool = options.pool;
    this.targets = options.targets;
    this.logger = options.logger;
  }

  /**
   * Returns `true` if a `(provider, model)` pair has been marked unavailable due to an auth error.
   */
  public isModelUnavailable(provider: string, model: string): boolean {
    return this.unavailableModels.has(`${provider}:${model}`);
  }

  /**
   * Tries eligible targets in order until one succeeds, or throws `AllProvidersFailedError`.
   *
   * @param request - Chat completion request.
   * @returns Response from the first succeeding provider.
   * @throws {AllProvidersFailedError} When all targets fail or are skipped.
   */
  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const estimatedTokens = estimateRequestTokens(request);
    const errors: unknown[] = [];

    for (let i = 0; i < this.targets.length; i += 1) {
      const target = this.targets[i];
      if (!target) continue;
      const { entry, client, limiter } = target;

      if (estimatedTokens > entry.maxContext) {
        continue;
      }

      const modelKey = `${entry.name}:${entry.model}`;
      if (this.unavailableModels.has(modelKey)) {
        continue;
      }

      try {
        if (limiter) {
          await limiter.acquire(estimatedTokens, request.signal);
        }
        const response = await client.chat(request);
        if (limiter) {
          const actual = response.usage.inputTokens + response.usage.outputTokens;
          limiter.adjustTokens(actual - estimatedTokens);
        }
        return response;
      } catch (err) {
        errors.push(err);
        if (err instanceof LlmError && err.kind === 'auth') {
          this.unavailableModels.add(modelKey);
        }

        const nextTarget = this.targets[i + 1];
        if (this.logger) {
          this.logger.warn(
            {
              pool: this.pool,
              fromProvider: entry.name,
              fromModel: entry.model,
              toProvider: nextTarget?.entry.name ?? null,
              reason: err instanceof Error ? err.message : String(err),
              capExceeded: err instanceof DailyCapExceededError,
            },
            'LLM provider hop',
          );
        }
      }
    }

    throw new AllProvidersFailedError(this.pool, errors);
  }
}
