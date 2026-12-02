import type { DatabaseClient } from '../db/client.js';
import type { Embedder } from '../llm/embedder.js';
import { type FtsSearchHit, searchChunksFts } from './fts.js';
import { type VectorSearchHit, searchChunksByTextVector } from './vector-search.js';

export const DEFAULT_RRF_K = 60;
export const DEFAULT_FTS_WEIGHT = 1;
export const DEFAULT_VECTOR_WEIGHT = 1;

export interface RrfOptions {
  /** RRF smoothing constant k (default 60). */
  k?: number;
  /** Weight applied to FTS reciprocal ranks (default 1). */
  ftsWeight?: number;
  /** Weight applied to vector reciprocal ranks (default 1). */
  vectorWeight?: number;
  /** Optional maximum number of fused results to return. */
  limit?: number;
}

export interface HybridSearchHit {
  chunkId: string;
  fileId: string;
  filePath: string;
  symbolId: string | null;
  startLine: number;
  endLine: number;
  text: string;
  contentHash: string;
  rrfScore: number;
  ftsRank: number | null;
  vectorRank: number | null;
  sources: Array<'fts' | 'vector'>;
}

export interface HybridSearchOptions extends RrfOptions {
  repoId: string;
  query: string;
  embedder: Embedder;
  ftsLimit?: number;
  vectorLimit?: number;
}

/**
 * Fuses FTS and vector search results using weighted Reciprocal Rank Fusion (RRF),
 * deduplicating by `chunkId` and sorting deterministically.
 */
export function fuseRrf(
  ftsHits: readonly FtsSearchHit[],
  vectorHits: readonly VectorSearchHit[],
  options: RrfOptions = {},
): HybridSearchHit[] {
  const k = Math.max(1, options.k ?? DEFAULT_RRF_K);
  const ftsWeight = Math.max(0, options.ftsWeight ?? DEFAULT_FTS_WEIGHT);
  const vectorWeight = Math.max(0, options.vectorWeight ?? DEFAULT_VECTOR_WEIGHT);

  const byChunkId = new Map<string, HybridSearchHit>();

  const seenFts = new Set<string>();
  let ftsRank = 0;
  for (const hit of ftsHits) {
    if (seenFts.has(hit.chunkId)) {
      continue;
    }
    seenFts.add(hit.chunkId);
    ftsRank++;

    const contrib = ftsWeight / (k + ftsRank);
    byChunkId.set(hit.chunkId, {
      chunkId: hit.chunkId,
      fileId: hit.fileId,
      filePath: hit.filePath,
      symbolId: hit.symbolId,
      startLine: hit.startLine,
      endLine: hit.endLine,
      text: hit.text,
      contentHash: hit.contentHash,
      rrfScore: contrib,
      ftsRank,
      vectorRank: null,
      sources: ['fts'],
    });
  }

  const seenVector = new Set<string>();
  let vectorRank = 0;
  for (const hit of vectorHits) {
    if (seenVector.has(hit.chunkId)) {
      continue;
    }
    seenVector.add(hit.chunkId);
    vectorRank++;

    const contrib = vectorWeight / (k + vectorRank);
    const existing = byChunkId.get(hit.chunkId);
    if (existing) {
      existing.rrfScore += contrib;
      existing.vectorRank = vectorRank;
      existing.sources.push('vector');
    } else {
      byChunkId.set(hit.chunkId, {
        chunkId: hit.chunkId,
        fileId: hit.fileId,
        filePath: hit.filePath,
        symbolId: hit.symbolId,
        startLine: hit.startLine,
        endLine: hit.endLine,
        text: hit.text,
        contentHash: hit.contentHash,
        rrfScore: contrib,
        ftsRank: null,
        vectorRank,
        sources: ['vector'],
      });
    }
  }

  const fused = Array.from(byChunkId.values()).sort((a, b) => {
    if (b.rrfScore !== a.rrfScore) {
      return b.rrfScore - a.rrfScore;
    }
    const aMinRank = Math.min(
      a.ftsRank ?? Number.POSITIVE_INFINITY,
      a.vectorRank ?? Number.POSITIVE_INFINITY,
    );
    const bMinRank = Math.min(
      b.ftsRank ?? Number.POSITIVE_INFINITY,
      b.vectorRank ?? Number.POSITIVE_INFINITY,
    );
    if (aMinRank !== bMinRank) {
      return aMinRank - bMinRank;
    }
    const pathCmp = a.filePath.localeCompare(b.filePath);
    if (pathCmp !== 0) {
      return pathCmp;
    }
    if (a.startLine !== b.startLine) {
      return a.startLine - b.startLine;
    }
    return a.chunkId.localeCompare(b.chunkId);
  });

  if (options.limit !== undefined) {
    return fused.slice(0, Math.max(0, options.limit));
  }
  return fused;
}

/**
 * Runs FTS and pgvector search in parallel for a repository and fuses their results via RRF.
 */
export async function searchChunksHybrid(
  db: DatabaseClient['db'],
  options: HybridSearchOptions,
): Promise<HybridSearchHit[]> {
  const candidateLimit = Math.max(20, (options.limit ?? 10) * 3);
  const ftsLimit = options.ftsLimit ?? candidateLimit;
  const vectorLimit = options.vectorLimit ?? candidateLimit;

  const [ftsHits, vectorHits] = await Promise.all([
    searchChunksFts(db, { repoId: options.repoId, query: options.query, limit: ftsLimit }),
    searchChunksByTextVector(db, {
      repoId: options.repoId,
      query: options.query,
      embedder: options.embedder,
      limit: vectorLimit,
    }),
  ]);

  return fuseRrf(ftsHits, vectorHits, {
    ...(options.k !== undefined ? { k: options.k } : {}),
    ...(options.ftsWeight !== undefined ? { ftsWeight: options.ftsWeight } : {}),
    ...(options.vectorWeight !== undefined ? { vectorWeight: options.vectorWeight } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
}
