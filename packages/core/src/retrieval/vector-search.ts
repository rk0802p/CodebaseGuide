import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { chunks, files } from '../db/schema.js';
import { type Embedder, EmbeddingError } from '../llm/embedder.js';

export const DEFAULT_VECTOR_LIMIT = 20;

export interface VectorSearchOptions {
  repoId: string;
  queryVector: readonly number[];
  limit?: number;
  expectedDimension?: number;
}

export interface VectorTextSearchOptions {
  repoId: string;
  query: string;
  embedder: Embedder;
  limit?: number;
}

export interface VectorSearchHit {
  chunkId: string;
  fileId: string;
  filePath: string;
  symbolId: string | null;
  startLine: number;
  endLine: number;
  text: string;
  contentHash: string;
  distance: number;
  score: number;
}

/**
 * Queries the top-k nearest-neighbor chunks in a single repository using pgvector
 * cosine distance (`<=>`), strictly isolated by `repo_id`.
 */
export async function searchChunksVector(
  db: DatabaseClient['db'],
  options: VectorSearchOptions,
): Promise<VectorSearchHit[]> {
  if (options.queryVector.length === 0) {
    return [];
  }
  if (
    options.expectedDimension !== undefined &&
    options.queryVector.length !== options.expectedDimension
  ) {
    throw new EmbeddingError(
      `Query vector dimension mismatch: expected ${options.expectedDimension}, got ${options.queryVector.length}`,
      'EMBEDDING_DIMENSION_MISMATCH',
    );
  }
  for (const val of options.queryVector) {
    if (!Number.isFinite(val)) {
      throw new EmbeddingError(
        'Query vector contains non-finite values',
        'EMBEDDING_INVALID_VECTOR',
      );
    }
  }

  const limit = Math.max(1, Math.min(200, options.limit ?? DEFAULT_VECTOR_LIMIT));
  const vectorLiteral = `[${options.queryVector.join(',')}]`;
  const distanceExpr = sql<number>`(${chunks.embedding} <=> ${vectorLiteral}::vector)::double precision`;

  const rows = await db
    .select({
      chunkId: chunks.id,
      fileId: chunks.fileId,
      filePath: files.path,
      symbolId: chunks.symbolId,
      startLine: chunks.startLine,
      endLine: chunks.endLine,
      text: chunks.text,
      contentHash: chunks.contentHash,
      distance: distanceExpr,
    })
    .from(chunks)
    .innerJoin(files, eq(chunks.fileId, files.id))
    .where(and(eq(chunks.repoId, options.repoId), isNotNull(chunks.embedding)))
    .orderBy(asc(distanceExpr), asc(files.path), asc(chunks.startLine), chunks.id)
    .limit(limit);

  return rows.map((row) => ({
    ...row,
    score: 1 - row.distance,
  }));
}

/**
 * Embeds a natural-language or code query using `embedder` and runs
 * `searchChunksVector` against the target repository.
 */
export async function searchChunksByTextVector(
  db: DatabaseClient['db'],
  options: VectorTextSearchOptions,
): Promise<VectorSearchHit[]> {
  const trimmed = options.query.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const [queryVector] = await options.embedder.embed([trimmed]);
  if (!queryVector) {
    return [];
  }
  return searchChunksVector(db, {
    repoId: options.repoId,
    queryVector,
    expectedDimension: options.embedder.dimension,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
}
