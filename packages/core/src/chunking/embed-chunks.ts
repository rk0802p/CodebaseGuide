import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { chunks } from '../db/schema.js';
import { type Embedder, EmbeddingError } from '../llm/embedder.js';

export const DEFAULT_EMBED_BATCH_SIZE = 64;

export interface EmbedChunksOptions {
  repoId: string;
  embedder: Embedder;
  /** Expected vector dimension (must match the pgvector column dimension). */
  expectedDimension?: number;
  /** Number of unique chunks per embedder API batch. */
  batchSize?: number;
  /** Optional in-memory cache keyed by chunk contentHash. */
  cacheByHash?: Map<string, number[]>;
}

export interface EmbedChunksSummary {
  totalMissing: number;
  embedded: number;
  cacheHits: number;
  batches: number;
}

/**
 * Batch-embeds all chunks for a repository whose `embedding` is NULL.
 * Reuses cached vectors (from `cacheByHash` or existing DB rows with the same `content_hash`),
 * commits each batch independently so crashes mid-way resume cleanly without re-embedding
 * completed batches, and aborts early on dimension mismatch.
 */
export async function embedRepoChunks(
  db: DatabaseClient['db'],
  options: EmbedChunksOptions,
): Promise<EmbedChunksSummary> {
  const expectedDim = options.expectedDimension ?? options.embedder.dimension;
  if (options.embedder.dimension !== expectedDim) {
    throw new EmbeddingError(
      `Embedder dimension mismatch: expected ${expectedDim}, got ${options.embedder.dimension}`,
      'EMBEDDING_DIMENSION_MISMATCH',
    );
  }

  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_EMBED_BATCH_SIZE);

  const missing = await db
    .select({
      id: chunks.id,
      contentHash: chunks.contentHash,
      text: chunks.text,
    })
    .from(chunks)
    .where(and(eq(chunks.repoId, options.repoId), isNull(chunks.embedding)))
    .orderBy(chunks.id);

  if (missing.length === 0) {
    return { totalMissing: 0, embedded: 0, cacheHits: 0, batches: 0 };
  }

  const cache = options.cacheByHash ?? new Map<string, number[]>();

  // Check DB for any already-embedded chunks sharing the same contentHash
  const uncachedHashes = Array.from(
    new Set(missing.map((m) => m.contentHash).filter((h) => !cache.has(h))),
  );
  if (uncachedHashes.length > 0) {
    const existingWithVec = await db
      .select({
        contentHash: chunks.contentHash,
        embedding: chunks.embedding,
      })
      .from(chunks)
      .where(and(inArray(chunks.contentHash, uncachedHashes), isNotNull(chunks.embedding)));

    for (const row of existingWithVec) {
      if (row.embedding && row.embedding.length === expectedDim && !cache.has(row.contentHash)) {
        cache.set(row.contentHash, row.embedding);
      }
    }
  }

  // Partition into cache hits vs chunks needing embedding
  const cacheHitRows: Array<{ id: string; vector: number[] }> = [];
  const toEmbedByHash = new Map<string, { text: string; ids: string[] }>();

  for (const row of missing) {
    const cached = cache.get(row.contentHash);
    if (cached) {
      if (cached.length !== expectedDim) {
        throw new EmbeddingError(
          `Cached embedding dimension mismatch: expected ${expectedDim}, got ${cached.length}`,
          'EMBEDDING_DIMENSION_MISMATCH',
        );
      }
      cacheHitRows.push({ id: row.id, vector: cached });
    } else {
      const group = toEmbedByHash.get(row.contentHash);
      if (group) {
        group.ids.push(row.id);
      } else {
        toEmbedByHash.set(row.contentHash, { text: row.text, ids: [row.id] });
      }
    }
  }

  if (cacheHitRows.length > 0) {
    await db.transaction(async (tx) => {
      for (const hit of cacheHitRows) {
        await tx
          .update(chunks)
          .set({ embedding: hit.vector })
          .where(and(eq(chunks.id, hit.id), isNull(chunks.embedding)));
      }
    });
  }

  const uniqueEntries = Array.from(toEmbedByHash.entries());
  let embedded = 0;
  let batches = 0;

  for (let i = 0; i < uniqueEntries.length; i += batchSize) {
    const batch = uniqueEntries.slice(i, i + batchSize);
    const texts = batch.map(([, entry]) => entry.text);
    const vectors = await options.embedder.embed(texts);

    if (vectors.length !== batch.length) {
      throw new EmbeddingError(
        `Embedder returned ${vectors.length} vectors for ${batch.length} inputs`,
        'EMBEDDING_COUNT_MISMATCH',
      );
    }

    for (const vec of vectors) {
      if (vec.length !== expectedDim) {
        throw new EmbeddingError(
          `Embedder vector dimension mismatch: expected ${expectedDim}, got ${vec.length}`,
          'EMBEDDING_DIMENSION_MISMATCH',
        );
      }
    }

    await db.transaction(async (tx) => {
      for (let j = 0; j < batch.length; j++) {
        const entry = batch[j];
        const vec = vectors[j];
        if (!entry || !vec) {
          continue;
        }
        const [contentHash, { ids }] = entry;
        cache.set(contentHash, vec);
        await tx
          .update(chunks)
          .set({ embedding: vec })
          .where(and(inArray(chunks.id, ids), isNull(chunks.embedding)));
        embedded += ids.length;
      }
    });

    batches++;
  }

  return {
    totalMissing: missing.length,
    embedded,
    cacheHits: cacheHitRows.length,
    batches,
  };
}
