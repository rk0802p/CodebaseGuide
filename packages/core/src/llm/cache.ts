import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/client.js';
import { getLlmCache, upsertLlmCache } from '../db/repositories.js';
import type { ModelPool } from './registry.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from './types.js';

export interface LlmCacheKeyInput {
  readonly promptVersion: string;
  readonly modelClass: ModelPool | string;
  readonly system: string;
  readonly messages: LlmChatRequest['messages'];
  readonly json?: boolean;
  readonly maxTokens: number;
  readonly temperature: number;
}

/**
 * Computes a deterministic SHA-256 cache key from prompt version, model class,
 * messages, and generation parameters.
 *
 * @param input - Cache key components.
 * @returns Hex-encoded SHA-256 digest.
 */
export function computeLlmCacheKey(input: LlmCacheKeyInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        promptVersion: input.promptVersion,
        modelClass: input.modelClass,
        system: input.system,
        messages: input.messages,
        json: input.json ?? false,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
      }),
    )
    .digest('hex');
}

export interface CachedLlmClientOptions {
  readonly inner: LlmClient;
  readonly db: AppDatabase;
  readonly promptVersion: string;
  readonly modelClass: ModelPool | string;
}

/**
 * Persistent `llm_cache`-backed `LlmClient` wrapper.
 * Cache hits bypass rate limiters and network calls, and concurrent identical
 * in-flight requests coalesce into a single underlying provider call.
 */
export class CachedLlmClient implements LlmClient {
  private readonly inner: LlmClient;
  private readonly db: AppDatabase;
  private readonly promptVersion: string;
  private readonly modelClass: string;
  private readonly inflight = new Map<string, Promise<LlmChatResponse>>();

  /**
   * Creates a caching `LlmClient` decorator.
   *
   * @param options - Underlying client, DB handle, prompt version, and model class.
   */
  public constructor(options: CachedLlmClientOptions) {
    this.inner = options.inner;
    this.db = options.db;
    this.promptVersion = options.promptVersion;
    this.modelClass = options.modelClass;
  }

  /**
   * Returns a cached response when available, coalesces identical in-flight calls,
   * or invokes the inner client and persists the result in `llm_cache`.
   *
   * @param request - Chat completion request.
   * @returns `LlmChatResponse` (from cache or provider).
   */
  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const cacheKey = computeLlmCacheKey({
      promptVersion: this.promptVersion,
      modelClass: this.modelClass,
      system: request.system,
      messages: request.messages,
      ...(request.json !== undefined ? { json: request.json } : {}),
      maxTokens: request.maxTokens,
      temperature: request.temperature,
    });

    const cached = await getLlmCache(this.db, cacheKey);
    if (cached) {
      return {
        text: cached.responseText,
        usage: {
          inputTokens: cached.inputTokens,
          outputTokens: cached.outputTokens,
        },
        provider: cached.provider,
        model: cached.model,
      };
    }

    const existing = this.inflight.get(cacheKey);
    if (existing) {
      return existing;
    }

    const pending = (async (): Promise<LlmChatResponse> => {
      const response = await this.inner.chat(request);
      await upsertLlmCache(this.db, {
        cacheKey,
        promptVersion: this.promptVersion,
        modelClass: this.modelClass,
        provider: response.provider,
        model: response.model,
        responseText: response.text,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      });
      return response;
    })();

    this.inflight.set(cacheKey, pending);
    try {
      return await pending;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }
}
