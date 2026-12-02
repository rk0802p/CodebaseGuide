import { and, eq } from 'drizzle-orm';
import { files as filesTable } from '../db/schema.js';
import type { GraphDbHandle } from './persist-edges.js';

export interface CentralityFileInput {
  fileId: string;
  path: string;
  isTest: boolean;
  isGenerated: boolean;
}

export interface FileGraphEdgeInput {
  srcFileId: string;
  dstFileId: string;
  weight?: number;
}

export interface ComputeCentralityOptions {
  damping?: number;
  iterations?: number;
  tolerance?: number;
}

/**
 * Computes deterministic PageRank centrality over the file-level import + call graph,
 * excluding test and generated files (which receive centrality 0).
 */
export function computeFileCentrality(
  input: {
    files: readonly CentralityFileInput[];
    edges: readonly FileGraphEdgeInput[];
  },
  options: ComputeCentralityOptions = {},
): Map<string, number> {
  const damping = options.damping ?? 0.85;
  const maxIterations = options.iterations ?? 60;
  const tolerance = options.tolerance ?? 1e-8;

  const scores = new Map<string, number>();
  const activeIds: string[] = [];

  const sortedFiles = [...input.files].sort((a, b) => a.fileId.localeCompare(b.fileId));
  for (const file of sortedFiles) {
    if (file.isTest || file.isGenerated) {
      scores.set(file.fileId, 0);
    } else {
      activeIds.push(file.fileId);
    }
  }

  const n = activeIds.length;
  if (n === 0) {
    return scores;
  }

  const activeIndex = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const id = activeIds[i];
    if (id !== undefined) {
      activeIndex.set(id, i);
    }
  }

  // Build weighted adjacency list: out[u] = Array<[v, weight]>
  const outWeights = new Array<Map<number, number>>(n);
  const outTotals = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    outWeights[i] = new Map<number, number>();
  }

  for (const edge of input.edges) {
    const u = activeIndex.get(edge.srcFileId);
    const v = activeIndex.get(edge.dstFileId);
    if (u === undefined || v === undefined || u === v) {
      continue;
    }
    const w = edge.weight ?? 1.0;
    if (w <= 0) continue;
    const adj = outWeights[u];
    if (!adj) continue;
    adj.set(v, (adj.get(v) ?? 0) + w);
    outTotals[u] = (outTotals[u] ?? 0) + w;
  }

  let ranks = new Float64Array(n).fill(1 / n);
  let nextRanks = new Float64Array(n);

  for (let iter = 0; iter < maxIterations; iter++) {
    let danglingSum = 0;
    for (let i = 0; i < n; i++) {
      if ((outTotals[i] ?? 0) === 0) {
        danglingSum += ranks[i] ?? 0;
      }
    }

    const base = (1 - damping) / n + (damping * danglingSum) / n;
    nextRanks.fill(base);

    for (let u = 0; u < n; u++) {
      const total = outTotals[u] ?? 0;
      if (total <= 0) continue;
      const rankU = ranks[u] ?? 0;
      const adj = outWeights[u];
      if (!adj) continue;
      for (const [v, w] of adj) {
        nextRanks[v] = (nextRanks[v] ?? 0) + damping * rankU * (w / total);
      }
    }

    let diff = 0;
    for (let i = 0; i < n; i++) {
      diff += Math.abs((nextRanks[i] ?? 0) - (ranks[i] ?? 0));
    }

    const tmp = ranks;
    ranks = nextRanks;
    nextRanks = tmp;

    if (diff < tolerance) {
      break;
    }
  }

  for (let i = 0; i < n; i++) {
    const id = activeIds[i];
    if (id !== undefined) {
      scores.set(id, ranks[i] ?? 0);
    }
  }

  return scores;
}

export async function persistFileCentrality(
  db: GraphDbHandle,
  repoId: string,
  scores: ReadonlyMap<string, number>,
): Promise<number> {
  if (scores.size === 0) {
    return 0;
  }

  return db.transaction(async (tx) => {
    let updated = 0;
    for (const [fileId, centrality] of scores) {
      const rows = await tx
        .update(filesTable)
        .set({ centrality })
        .where(and(eq(filesTable.repoId, repoId), eq(filesTable.id, fileId)))
        .returning({ id: filesTable.id });
      updated += rows.length;
    }
    return updated;
  });
}
