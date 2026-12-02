import crypto from 'node:crypto';
import { posix as path } from 'node:path';
import { eq } from 'drizzle-orm';
import { modules as modulesTable } from '../db/schema.js';
import type { FileGraphEdgeInput } from './centrality.js';
import type { GraphDbHandle } from './persist-edges.js';

export interface ClusteringFileInput {
  fileId: string;
  path: string;
  centrality?: number;
}

export interface ModuleCluster {
  id: string;
  name: string;
  centrality: number;
  memberFileIds: string[];
  memberPaths: string[];
}

export interface ClusterModulesOptions {
  minClusterSize?: number;
  maxClusterSize?: number;
  dirAffinityWeight?: number;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function dirOf(p: string): string {
  const d = path.dirname(normalizePath(p));
  return d === '.' ? '' : d;
}

/**
 * Generates a deterministic UUID-shaped ID from the sorted member file IDs.
 */
export function deriveStableModuleId(sortedMemberFileIds: readonly string[]): string {
  const hex = crypto
    .createHash('sha256')
    .update(sortedMemberFileIds.join('|'))
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function derivePlaceholderName(memberPaths: readonly string[]): string {
  if (memberPaths.length === 0) {
    return 'module:empty';
  }
  const counts = new Map<string, number>();
  for (const p of memberPaths) {
    const dir = dirOf(p) || 'root';
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  let bestDir = 'root';
  let bestCount = -1;
  for (const [dir, count] of Array.from(counts.entries()).sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (count > bestCount) {
      bestCount = count;
      bestDir = dir;
    }
  }
  return `module:${bestDir}`;
}

/**
 * Deterministic Louvain-style community detection blended with directory affinity,
 * followed by size-bound split/merge enforcement.
 * Every input file is assigned to exactly one module.
 */
export function clusterFilesIntoModules(
  files: readonly ClusteringFileInput[],
  edges: readonly FileGraphEdgeInput[],
  options: ClusterModulesOptions = {},
): ModuleCluster[] {
  if (files.length === 0) {
    return [];
  }

  const maxSize = Math.max(2, options.maxClusterSize ?? 25);
  const minSize = Math.max(1, Math.min(options.minClusterSize ?? 2, maxSize));
  const dirAffinity = options.dirAffinityWeight ?? 0.35;

  const sortedFiles = [...files].sort(
    (a, b) =>
      normalizePath(a.path).localeCompare(normalizePath(b.path)) ||
      a.fileId.localeCompare(b.fileId),
  );
  const n = sortedFiles.length;
  const indexById = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const f = sortedFiles[i];
    if (f) indexById.set(f.fileId, i);
  }

  // Build symmetric weighted adjacency list
  const adj: Array<Map<number, number>> = Array.from(
    { length: n },
    () => new Map<number, number>(),
  );
  const addWeight = (u: number, v: number, w: number): void => {
    if (u === v || w <= 0) return;
    const mapU = adj[u];
    const mapV = adj[v];
    if (!mapU || !mapV) return;
    mapU.set(v, (mapU.get(v) ?? 0) + w);
    mapV.set(u, (mapV.get(u) ?? 0) + w);
  };

  for (const edge of edges) {
    const u = indexById.get(edge.srcFileId);
    const v = indexById.get(edge.dstFileId);
    if (u !== undefined && v !== undefined) {
      addWeight(u, v, edge.weight ?? 1.0);
    }
  }

  // Directory affinity edges (scaled so large directories don't swamp real dependency edges)
  if (dirAffinity > 0) {
    const byDir = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const f = sortedFiles[i];
      if (!f) continue;
      const d = dirOf(f.path);
      const list = byDir.get(d) ?? [];
      list.push(i);
      byDir.set(d, list);
    }
    for (const members of byDir.values()) {
      if (members.length < 2) continue;
      const perPair = dirAffinity / Math.max(1, members.length - 1);
      for (let a = 0; a < members.length; a++) {
        for (let b = a + 1; b < members.length; b++) {
          const u = members[a];
          const v = members[b];
          if (u !== undefined && v !== undefined) {
            addWeight(u, v, perPair);
          }
        }
      }
    }
  }

  const degree = new Float64Array(n);
  let totalWeight2m = 0;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const w of (adj[i] ?? new Map()).values()) {
      sum += w;
    }
    degree[i] = sum;
    totalWeight2m += sum;
  }

  // Deterministic greedy modularity optimization (Louvain Phase 1)
  const community = new Int32Array(n);
  const commDegreeSum = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    community[i] = i;
    commDegreeSum[i] = degree[i] ?? 0;
  }

  if (totalWeight2m > 0) {
    for (let pass = 0; pass < 15; pass++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        const oldComm = community[i] ?? i;
        const ki = degree[i] ?? 0;

        // Compute weight from node i to each neighboring community
        const neighborCommWeights = new Map<number, number>();
        for (const [nb, w] of adj[i] ?? new Map()) {
          const c = community[nb] ?? nb;
          neighborCommWeights.set(c, (neighborCommWeights.get(c) ?? 0) + w);
        }

        // Remove i from oldComm temporarily
        commDegreeSum[oldComm] = (commDegreeSum[oldComm] ?? 0) - ki;
        const kInOld = neighborCommWeights.get(oldComm) ?? 0;
        const oldGain = kInOld - ((commDegreeSum[oldComm] ?? 0) * ki) / totalWeight2m;

        let bestComm = oldComm;
        let bestGain = oldGain;

        const candidateComms = Array.from(neighborCommWeights.keys()).sort((a, b) => a - b);
        for (const cand of candidateComms) {
          if (cand === oldComm) continue;
          const kInCand = neighborCommWeights.get(cand) ?? 0;
          const gain = kInCand - ((commDegreeSum[cand] ?? 0) * ki) / totalWeight2m;
          if (gain > bestGain + 1e-12) {
            bestGain = gain;
            bestComm = cand;
          }
        }

        community[i] = bestComm;
        commDegreeSum[bestComm] = (commDegreeSum[bestComm] ?? 0) + ki;
        if (bestComm !== oldComm) {
          moved = true;
        }
      }
      if (!moved) break;
    }
  }

  // Group into initial clusters
  const rawGroups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const c = community[i] ?? i;
    const list = rawGroups.get(c) ?? [];
    list.push(i);
    rawGroups.set(c, list);
  }

  let groups: number[][] = Array.from(rawGroups.values()).map((g) => g.sort((a, b) => a - b));

  // Enforce maxClusterSize by splitting oversized groups deterministically
  const splitGroups: number[][] = [];
  for (const g of groups) {
    if (g.length <= maxSize) {
      splitGroups.push(g);
    } else {
      for (let start = 0; start < g.length; start += maxSize) {
        splitGroups.push(g.slice(start, start + maxSize));
      }
    }
  }
  groups = splitGroups;

  // Enforce minClusterSize by merging undersized groups into best connected neighbor group
  if (n >= minSize && groups.length > 1) {
    let changed = true;
    while (changed) {
      changed = false;
      const smallIdx = groups.findIndex((g) => g.length < minSize);
      if (smallIdx === -1) break;
      const smallGroup = groups[smallIdx];
      if (!smallGroup) break;

      let bestTargetIdx = -1;
      let bestScore = -1;

      for (let j = 0; j < groups.length; j++) {
        if (j === smallIdx) continue;
        const target = groups[j];
        if (!target || target.length + smallGroup.length > maxSize) continue;

        let linkWeight = 0;
        for (const u of smallGroup) {
          const mapU = adj[u];
          if (!mapU) continue;
          for (const v of target) {
            linkWeight += mapU.get(v) ?? 0;
          }
        }
        // Prefer strongest connection, then smallest resulting cluster
        const score = linkWeight * 1000 - target.length;
        if (bestTargetIdx === -1 || score > bestScore) {
          bestScore = score;
          bestTargetIdx = j;
        }
      }

      if (bestTargetIdx !== -1) {
        const target = groups[bestTargetIdx];
        if (target) {
          groups[bestTargetIdx] = [...target, ...smallGroup].sort((a, b) => a - b);
          groups.splice(smallIdx, 1);
          changed = true;
        }
      } else {
        break;
      }
    }
  }

  // Convert to ModuleCluster records with stable IDs and placeholder names
  const nameCounts = new Map<string, number>();
  const built: ModuleCluster[] = groups
    .map((memberIndices) => {
      const members = memberIndices
        .map((idx) => sortedFiles[idx])
        .filter((f): f is ClusteringFileInput => f !== undefined);
      const sortedMemberIds = members.map((m) => m.fileId).sort();
      const sortedMemberPaths = members.map((m) => normalizePath(m.path)).sort();
      const centrality = members.reduce((acc, m) => acc + (m.centrality ?? 0), 0);
      const baseName = derivePlaceholderName(sortedMemberPaths);
      return {
        id: deriveStableModuleId(sortedMemberIds),
        name: baseName,
        centrality,
        memberFileIds: sortedMemberIds,
        memberPaths: sortedMemberPaths,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const mod of built) {
    const count = (nameCounts.get(mod.name) ?? 0) + 1;
    nameCounts.set(mod.name, count);
    if (count > 1) {
      mod.name = `${mod.name}#${count}`;
    }
  }

  return built;
}

export async function persistModules(
  db: GraphDbHandle,
  repoId: string,
  clusters: readonly ModuleCluster[],
): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.delete(modulesTable).where(eq(modulesTable.repoId, repoId));
    if (clusters.length === 0) {
      return 0;
    }
    const rows = await tx
      .insert(modulesTable)
      .values(
        clusters.map((c) => ({
          id: c.id,
          repoId,
          name: c.name,
          centrality: c.centrality,
          memberFileIds: c.memberFileIds,
        })),
      )
      .returning({ id: modulesTable.id });
    return rows.length;
  });
}
