import { and, desc, eq, gte, inArray, or } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { chunks, edges, files } from '../db/schema.js';
import type { HybridSearchHit } from './hybrid-rrf.js';

export const DEFAULT_EXPANSION_MIN_CONFIDENCE = 0.7;
export const DEFAULT_EXPANSION_MAX_SEEDS = 5;
export const DEFAULT_EXPANSION_MAX_ADDED = 10;
export const DEFAULT_EXPANSION_TOKEN_BUDGET = 4000;

export type ExpansionRelation = 'seed' | 'caller' | 'callee' | 'test';

export interface GraphExpansionOptions {
  repoId: string;
  seeds: readonly HybridSearchHit[];
  /** Minimum edge confidence to follow (default 0.7). */
  minConfidence?: number;
  /** Maximum number of top seed hits to expand (default 5). */
  maxSeeds?: number;
  /** Maximum number of neighbor chunks to add (default 10). */
  maxAddedChunks?: number;
  /** Total token budget across seeds + expanded neighbors (default 4000). */
  tokenBudget?: number;
  /** Optional custom token estimator (defaults to ceil(chars / 4)). */
  estimateTokens?: (text: string) => number;
}

export interface ExpandedChunk {
  chunkId: string;
  fileId: string;
  filePath: string;
  symbolId: string | null;
  startLine: number;
  endLine: number;
  text: string;
  contentHash: string;
  relation: ExpansionRelation;
  viaEdgeConfidence: number | null;
  estimatedTokens: number;
}

export interface GraphExpansionResult {
  chunks: ExpandedChunk[];
  totalTokens: number;
  addedCount: number;
  truncatedByBudget: boolean;
}

export function defaultEstimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Expands top retrieval hits with callers, callees, and test chunks from the repo graph,
 * enforcing confidence filtering, deduplication, cycle safety, and a strict token budget.
 */
export async function expandHitsWithGraph(
  db: DatabaseClient['db'],
  options: GraphExpansionOptions,
): Promise<GraphExpansionResult> {
  if (options.seeds.length === 0) {
    return { chunks: [], totalTokens: 0, addedCount: 0, truncatedByBudget: false };
  }

  const minConfidence = options.minConfidence ?? DEFAULT_EXPANSION_MIN_CONFIDENCE;
  const maxSeeds = Math.max(1, options.maxSeeds ?? DEFAULT_EXPANSION_MAX_SEEDS);
  const maxAddedChunks = Math.max(0, options.maxAddedChunks ?? DEFAULT_EXPANSION_MAX_ADDED);
  const tokenBudget = Math.max(1, options.tokenBudget ?? DEFAULT_EXPANSION_TOKEN_BUDGET);
  const estimate = options.estimateTokens ?? defaultEstimateTokens;

  const resultChunks: ExpandedChunk[] = [];
  const seenChunkIds = new Set<string>();
  let usedTokens = 0;
  let truncatedByBudget = false;

  for (const seed of options.seeds) {
    if (seenChunkIds.has(seed.chunkId)) {
      continue;
    }
    const tokens = estimate(seed.text);
    if (resultChunks.length > 0 && usedTokens + tokens > tokenBudget) {
      truncatedByBudget = true;
      break;
    }
    seenChunkIds.add(seed.chunkId);
    usedTokens += tokens;
    resultChunks.push({
      chunkId: seed.chunkId,
      fileId: seed.fileId,
      filePath: seed.filePath,
      symbolId: seed.symbolId,
      startLine: seed.startLine,
      endLine: seed.endLine,
      text: seed.text,
      contentHash: seed.contentHash,
      relation: 'seed',
      viaEdgeConfidence: null,
      estimatedTokens: tokens,
    });
  }

  if (maxAddedChunks === 0 || truncatedByBudget || usedTokens >= tokenBudget) {
    return {
      chunks: resultChunks,
      totalTokens: usedTokens,
      addedCount: 0,
      truncatedByBudget,
    };
  }

  const seedsToExpand = resultChunks.slice(0, maxSeeds);
  const seedSymbolIds = Array.from(
    new Set(seedsToExpand.map((s) => s.symbolId).filter((id): id is string => id !== null)),
  );
  const seedFileIds = Array.from(new Set(seedsToExpand.map((s) => s.fileId)));

  const edgeFilters = [];
  if (seedSymbolIds.length > 0) {
    edgeFilters.push(
      and(
        eq(edges.kind, 'calls'),
        eq(edges.srcType, 'symbol'),
        eq(edges.dstType, 'symbol'),
        or(inArray(edges.srcId, seedSymbolIds), inArray(edges.dstId, seedSymbolIds)),
      ),
    );
    edgeFilters.push(
      and(
        eq(edges.kind, 'tests'),
        eq(edges.srcType, 'file'),
        eq(edges.dstType, 'symbol'),
        inArray(edges.dstId, seedSymbolIds),
      ),
    );
  }
  if (seedFileIds.length > 0) {
    edgeFilters.push(
      and(
        eq(edges.kind, 'tests'),
        eq(edges.srcType, 'file'),
        eq(edges.dstType, 'file'),
        inArray(edges.dstId, seedFileIds),
      ),
    );
  }

  if (edgeFilters.length === 0) {
    return {
      chunks: resultChunks,
      totalTokens: usedTokens,
      addedCount: 0,
      truncatedByBudget: false,
    };
  }

  const candidateEdges = await db
    .select({
      kind: edges.kind,
      srcType: edges.srcType,
      srcId: edges.srcId,
      dstType: edges.dstType,
      dstId: edges.dstId,
      confidence: edges.confidence,
    })
    .from(edges)
    .where(
      and(
        eq(edges.repoId, options.repoId),
        gte(edges.confidence, minConfidence),
        or(...edgeFilters),
      ),
    )
    .orderBy(desc(edges.confidence), edges.srcId, edges.dstId);

  const seedSymbolSet = new Set(seedSymbolIds);
  const neighborSymbolPrefs = new Map<
    string,
    { relation: 'caller' | 'callee'; confidence: number }
  >();
  const neighborTestFilePrefs = new Map<string, number>();

  for (const edge of candidateEdges) {
    if (edge.kind === 'calls') {
      if (seedSymbolSet.has(edge.srcId) && !seedSymbolSet.has(edge.dstId)) {
        const prev = neighborSymbolPrefs.get(edge.dstId);
        if (!prev || edge.confidence > prev.confidence) {
          neighborSymbolPrefs.set(edge.dstId, { relation: 'callee', confidence: edge.confidence });
        }
      }
      if (seedSymbolSet.has(edge.dstId) && !seedSymbolSet.has(edge.srcId)) {
        const prev = neighborSymbolPrefs.get(edge.srcId);
        if (!prev || edge.confidence > prev.confidence) {
          neighborSymbolPrefs.set(edge.srcId, { relation: 'caller', confidence: edge.confidence });
        }
      }
    } else if (edge.kind === 'tests') {
      const prev = neighborTestFilePrefs.get(edge.srcId);
      if (prev === undefined || edge.confidence > prev) {
        neighborTestFilePrefs.set(edge.srcId, edge.confidence);
      }
    }
  }

  const neighborSymbolIds = Array.from(neighborSymbolPrefs.keys());
  const neighborTestFileIds = Array.from(neighborTestFilePrefs.keys());
  if (neighborSymbolIds.length === 0 && neighborTestFileIds.length === 0) {
    return {
      chunks: resultChunks,
      totalTokens: usedTokens,
      addedCount: 0,
      truncatedByBudget: false,
    };
  }

  const chunkFilters = [];
  if (neighborSymbolIds.length > 0) {
    chunkFilters.push(inArray(chunks.symbolId, neighborSymbolIds));
  }
  if (neighborTestFileIds.length > 0) {
    chunkFilters.push(inArray(chunks.fileId, neighborTestFileIds));
  }

  const candidateChunks = await db
    .select({
      chunkId: chunks.id,
      fileId: chunks.fileId,
      filePath: files.path,
      symbolId: chunks.symbolId,
      startLine: chunks.startLine,
      endLine: chunks.endLine,
      text: chunks.text,
      contentHash: chunks.contentHash,
    })
    .from(chunks)
    .innerJoin(files, eq(chunks.fileId, files.id))
    .where(and(eq(chunks.repoId, options.repoId), or(...chunkFilters)));

  // Score and sort candidates deterministically by edge confidence DESC, then chunkId
  const rankedNeighbors = candidateChunks
    .filter((c) => !seenChunkIds.has(c.chunkId))
    .map((c) => {
      const symPref = c.symbolId ? neighborSymbolPrefs.get(c.symbolId) : undefined;
      const testConf = neighborTestFilePrefs.get(c.fileId);
      const relation: ExpansionRelation = symPref
        ? symPref.relation
        : testConf !== undefined
          ? 'test'
          : 'callee';
      const confidence = symPref?.confidence ?? testConf ?? 0;
      return { ...c, relation, confidence };
    })
    .sort((a, b) => b.confidence - a.confidence || a.chunkId.localeCompare(b.chunkId));

  let addedCount = 0;
  for (const neighbor of rankedNeighbors) {
    if (addedCount >= maxAddedChunks) {
      break;
    }
    if (seenChunkIds.has(neighbor.chunkId)) {
      continue;
    }
    const tokens = estimate(neighbor.text);
    if (usedTokens + tokens > tokenBudget) {
      truncatedByBudget = true;
      continue;
    }
    seenChunkIds.add(neighbor.chunkId);
    usedTokens += tokens;
    addedCount++;
    resultChunks.push({
      chunkId: neighbor.chunkId,
      fileId: neighbor.fileId,
      filePath: neighbor.filePath,
      symbolId: neighbor.symbolId,
      startLine: neighbor.startLine,
      endLine: neighbor.endLine,
      text: neighbor.text,
      contentHash: neighbor.contentHash,
      relation: neighbor.relation,
      viaEdgeConfidence: neighbor.confidence,
      estimatedTokens: tokens,
    });
  }

  return {
    chunks: resultChunks,
    totalTokens: usedTokens,
    addedCount,
    truncatedByBudget,
  };
}
