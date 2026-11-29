import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../errors.js';

/**
 * Provider-agnostic text embedding interface.
 */
export interface Embedder {
  /** Expected vector dimension produced by this embedder. */
  readonly dimension: number;

  /**
   * Computes embedding vectors for each input text in order.
   *
   * @param texts - Array of input strings to embed.
   * @returns Array of embedding vectors, one per input text.
   * @throws {EmbeddingError} On provider failure or dimension mismatch.
   */
  embed(texts: readonly string[]): Promise<number[][]>;
}

/**
 * Typed error thrown by embedding providers.
 */
export class EmbeddingError extends AppError {}

const embeddingsResponseSchema = z.object({
  data: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      embedding: z.array(z.number()),
    }),
  ),
});

export interface OpenAiCompatEmbedderOptions {
  readonly baseURL: string;
  readonly model: string;
  readonly expectedDimension: number;
  readonly apiKey?: string | undefined;
  readonly batchSize?: number;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

/**
 * OpenAI-compatible `/embeddings` client (used for local Ollama and compatible endpoints).
 * Splits large inputs into batches and enforces `expectedDimension` on every vector.
 */
export class OpenAiCompatEmbedder implements Embedder {
  public readonly dimension: number;
  private readonly baseURL: string;
  private readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  /**
   * Creates an OpenAI-compatible embedder.
   *
   * @param options - Endpoint URL, model id, expected vector dimension, and batching config.
   */
  public constructor(options: OpenAiCompatEmbedderOptions) {
    if (!Number.isInteger(options.expectedDimension) || options.expectedDimension <= 0) {
      throw new EmbeddingError(
        'EMBEDDING_INVALID_DIM',
        `Invalid expectedDimension: ${options.expectedDimension}`,
      );
    }
    this.dimension = options.expectedDimension;
    this.baseURL = options.baseURL.replace(/\/+$/, '');
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.batchSize = Math.max(1, options.batchSize ?? 32);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * Embeds `texts` in batches of `batchSize` and validates every returned vector's length.
   *
   * @param texts - Input strings to embed.
   * @returns Embedding vectors matching `texts` order.
   * @throws {EmbeddingError} On HTTP/network errors or dimension mismatches.
   */
  public async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const batchVectors = await this.embedBatch(batch);
      results.push(...batchVectors);
    }
    return results;
  }

  private async embedBatch(batch: readonly string[]): Promise<number[][]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const response = await this.fetchFn(`${this.baseURL}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.model, input: batch }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new EmbeddingError(
          'EMBEDDING_HTTP_ERROR',
          `Embedding endpoint returned HTTP ${response.status}`,
        );
      }

      const raw = (await response.json()) as unknown;
      const parsed = embeddingsResponseSchema.safeParse(raw);
      if (!parsed.success) {
        throw new EmbeddingError(
          'EMBEDDING_BAD_RESPONSE',
          `Invalid embedding response schema: ${parsed.error.message}`,
        );
      }

      const sorted = [...parsed.data.data].sort((a, b) => a.index - b.index);
      if (sorted.length !== batch.length) {
        throw new EmbeddingError(
          'EMBEDDING_COUNT_MISMATCH',
          `Expected ${batch.length} embeddings, got ${sorted.length}`,
        );
      }

      for (const item of sorted) {
        if (item.embedding.length !== this.dimension) {
          throw new EmbeddingError(
            'EMBEDDING_DIMENSION_MISMATCH',
            `Expected embedding dimension ${this.dimension}, got ${item.embedding.length}`,
          );
        }
      }

      return sorted.map((item) => item.embedding);
    } catch (err) {
      if (err instanceof EmbeddingError) {
        throw err;
      }
      throw new EmbeddingError(
        'EMBEDDING_REQUEST_FAILED',
        `Embedding request failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Decorator that caches embeddings by SHA-256 content hash and enforces
 * output vector dimension against `inner.dimension`.
 */
export class CachedEmbedder implements Embedder {
  public readonly dimension: number;
  private readonly inner: Embedder;
  private readonly cache = new Map<string, number[]>();

  public constructor(inner: Embedder) {
    this.inner = inner;
    this.dimension = inner.dimension;
  }

  /**
   * Returns cached embeddings for previously seen texts and only calls `inner.embed()`
   * for cache misses.
   *
   * @param texts - Input strings to embed.
   * @returns Embedding vectors matching `texts` order.
   */
  public async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    const hashes = texts.map((t) => createHash('sha256').update(t).digest('hex'));
    const missingIndices: number[] = [];
    const missingTexts: string[] = [];

    for (let i = 0; i < texts.length; i += 1) {
      const hash = hashes[i];
      const text = texts[i];
      if (hash !== undefined && text !== undefined && !this.cache.has(hash)) {
        missingIndices.push(i);
        missingTexts.push(text);
      }
    }

    if (missingTexts.length > 0) {
      const fresh = await this.inner.embed(missingTexts);
      for (let j = 0; j < missingTexts.length; j += 1) {
        const vec = fresh[j];
        const origIdx = missingIndices[j];
        const hash = origIdx !== undefined ? hashes[origIdx] : undefined;
        if (!vec || vec.length !== this.dimension) {
          throw new EmbeddingError(
            'EMBEDDING_DIMENSION_MISMATCH',
            `Expected embedding dimension ${this.dimension}, got ${vec?.length ?? 0}`,
          );
        }
        if (hash !== undefined) {
          this.cache.set(hash, vec);
        }
      }
    }

    return hashes.map((h) => {
      const hit = this.cache.get(h);
      if (!hit) {
        throw new EmbeddingError('EMBEDDING_CACHE_ERROR', 'Missing cached vector after fill');
      }
      return hit;
    });
  }
}
