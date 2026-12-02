import type { EdgeKind, EdgeNodeType } from '../domain/schemas.js';

export interface GraphEdgeRecord {
  srcType: EdgeNodeType;
  srcId: string;
  dstType: EdgeNodeType;
  dstId: string;
  kind: EdgeKind;
  confidence: number;
  meta: Record<string, unknown>;
}

export const HARD_MAX_DEPTH = 20;
export const DEFAULT_MAX_NODES = 500;
export const DEFAULT_MAX_EDGES = 2000;

function compareEdgesDeterministic(a: GraphEdgeRecord, b: GraphEdgeRecord): number {
  return (
    b.confidence - a.confidence ||
    a.kind.localeCompare(b.kind) ||
    a.srcId.localeCompare(b.srcId) ||
    a.dstId.localeCompare(b.dstId)
  );
}

export type NeighborDirection = 'out' | 'in' | 'both';

export interface SubgraphOptions {
  dir?: NeighborDirection;
  kinds?: readonly EdgeKind[];
  minConfidence?: number;
  maxNodes?: number;
  maxEdges?: number;
}

export interface SubgraphResult {
  nodes: string[];
  edges: GraphEdgeRecord[];
  truncated: boolean;
}

export interface TraceOptions {
  maxDepth?: number;
  minConfidence?: number;
  fanOutCap?: number;
  kinds?: readonly EdgeKind[];
  maxTotalNodes?: number;
}

export interface TraceResult {
  root: string;
  visitedNodes: string[];
  edges: GraphEdgeRecord[];
  depths: Record<string, number>;
  truncated: boolean;
  truncatedNodes: string[];
}

export interface ShortestPathOptions {
  maxDepth?: number;
  kinds?: readonly EdgeKind[];
  minConfidence?: number;
  dir?: 'out' | 'both';
}

export interface ShortestPathResult {
  found: boolean;
  path: string[];
  edges: GraphEdgeRecord[];
}

export class RepoGraph {
  private readonly outAdj = new Map<string, GraphEdgeRecord[]>();
  private readonly inAdj = new Map<string, GraphEdgeRecord[]>();
  private readonly allNodes = new Set<string>();

  constructor(edges: readonly GraphEdgeRecord[]) {
    for (const edge of edges) {
      this.allNodes.add(edge.srcId);
      this.allNodes.add(edge.dstId);

      const outList = this.outAdj.get(edge.srcId) ?? [];
      outList.push(edge);
      this.outAdj.set(edge.srcId, outList);

      const inList = this.inAdj.get(edge.dstId) ?? [];
      inList.push(edge);
      this.inAdj.set(edge.dstId, inList);
    }

    for (const list of this.outAdj.values()) {
      list.sort(compareEdgesDeterministic);
    }
    for (const list of this.inAdj.values()) {
      list.sort(compareEdgesDeterministic);
    }
  }

  hasNode(nodeId: string): boolean {
    return this.allNodes.has(nodeId);
  }

  neighbors(
    nodeId: string,
    dir: NeighborDirection = 'both',
    kinds?: readonly EdgeKind[],
    minConfidence = 0,
  ): GraphEdgeRecord[] {
    const kindSet = kinds && kinds.length > 0 ? new Set(kinds) : null;
    const matches = (e: GraphEdgeRecord): boolean =>
      e.confidence >= minConfidence && (kindSet === null || kindSet.has(e.kind));

    const results: GraphEdgeRecord[] = [];
    if (dir === 'out' || dir === 'both') {
      for (const e of this.outAdj.get(nodeId) ?? []) {
        if (matches(e)) results.push(e);
      }
    }
    if (dir === 'in' || dir === 'both') {
      for (const e of this.inAdj.get(nodeId) ?? []) {
        if (matches(e)) results.push(e);
      }
    }
    return results;
  }

  subgraph(
    seedNodes: readonly string[],
    depth: number,
    options: SubgraphOptions = {},
  ): SubgraphResult {
    const boundedDepth = Math.max(0, Math.min(Math.floor(depth), HARD_MAX_DEPTH));
    const dir = options.dir ?? 'both';
    const minConfidence = options.minConfidence ?? 0;
    const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
    const maxEdges = options.maxEdges ?? DEFAULT_MAX_EDGES;

    const visited = new Set<string>();
    const edgeSet = new Set<GraphEdgeRecord>();
    let truncated = false;

    const queue: Array<{ nodeId: string; d: number }> = [];
    for (const seed of seedNodes) {
      if (!visited.has(seed)) {
        if (visited.size >= maxNodes) {
          truncated = true;
          break;
        }
        visited.add(seed);
        queue.push({ nodeId: seed, d: 0 });
      }
    }

    let head = 0;
    while (head < queue.length) {
      const current = queue[head];
      head += 1;
      if (!current || current.d >= boundedDepth) {
        continue;
      }

      const adj = this.neighbors(current.nodeId, dir, options.kinds, minConfidence);
      for (const edge of adj) {
        const nextId = edge.srcId === current.nodeId ? edge.dstId : edge.srcId;
        if (!visited.has(nextId)) {
          if (visited.size >= maxNodes) {
            truncated = true;
            continue;
          }
          visited.add(nextId);
          queue.push({ nodeId: nextId, d: current.d + 1 });
        }
        if (edgeSet.size >= maxEdges) {
          truncated = true;
          break;
        }
        edgeSet.add(edge);
      }
    }

    return {
      nodes: Array.from(visited),
      edges: Array.from(edgeSet).sort(compareEdgesDeterministic),
      truncated,
    };
  }

  trace(entryNode: string, options: TraceOptions = {}): TraceResult {
    const maxDepth = Math.max(0, Math.min(Math.floor(options.maxDepth ?? 5), HARD_MAX_DEPTH));
    const minConfidence = options.minConfidence ?? 0;
    const fanOutCap = Math.max(1, options.fanOutCap ?? 10);
    const maxTotalNodes = Math.max(1, options.maxTotalNodes ?? DEFAULT_MAX_NODES);

    const visited = new Set<string>([entryNode]);
    const depths: Record<string, number> = { [entryNode]: 0 };
    const collectedEdges: GraphEdgeRecord[] = [];
    const truncatedNodeSet = new Set<string>();
    let truncated = false;

    const queue: Array<{ nodeId: string; d: number }> = [{ nodeId: entryNode, d: 0 }];
    let head = 0;

    while (head < queue.length) {
      const current = queue[head];
      head += 1;
      if (!current || current.d >= maxDepth) {
        continue;
      }

      const outgoing = this.neighbors(current.nodeId, 'out', options.kinds, minConfidence);
      let keptOutgoing = outgoing;
      if (outgoing.length > fanOutCap) {
        truncated = true;
        truncatedNodeSet.add(current.nodeId);
        keptOutgoing = outgoing.slice(0, fanOutCap);
      }

      for (const edge of keptOutgoing) {
        collectedEdges.push(edge);
        if (!visited.has(edge.dstId)) {
          if (visited.size >= maxTotalNodes) {
            truncated = true;
            truncatedNodeSet.add(current.nodeId);
            continue;
          }
          visited.add(edge.dstId);
          depths[edge.dstId] = current.d + 1;
          queue.push({ nodeId: edge.dstId, d: current.d + 1 });
        }
      }
    }

    return {
      root: entryNode,
      visitedNodes: Array.from(visited),
      edges: collectedEdges,
      depths,
      truncated,
      truncatedNodes: Array.from(truncatedNodeSet),
    };
  }

  shortestPath(
    fromNode: string,
    toNode: string,
    options: ShortestPathOptions = {},
  ): ShortestPathResult {
    if (fromNode === toNode) {
      return { found: true, path: [fromNode], edges: [] };
    }

    const maxDepth = Math.max(0, Math.min(Math.floor(options.maxDepth ?? 12), HARD_MAX_DEPTH));
    const dir = options.dir ?? 'out';
    const minConfidence = options.minConfidence ?? 0;

    const visited = new Set<string>([fromNode]);
    const parent = new Map<string, { prev: string; edge: GraphEdgeRecord }>();
    const queue: Array<{ nodeId: string; d: number }> = [{ nodeId: fromNode, d: 0 }];
    let head = 0;

    while (head < queue.length) {
      const current = queue[head];
      head += 1;
      if (!current || current.d >= maxDepth) {
        continue;
      }

      const adj = this.neighbors(current.nodeId, dir, options.kinds, minConfidence);
      for (const edge of adj) {
        const nextId = edge.srcId === current.nodeId ? edge.dstId : edge.srcId;
        if (visited.has(nextId)) {
          continue;
        }
        visited.add(nextId);
        parent.set(nextId, { prev: current.nodeId, edge });

        if (nextId === toNode) {
          const pathNodes: string[] = [toNode];
          const pathEdges: GraphEdgeRecord[] = [];
          let cursor = toNode;
          while (cursor !== fromNode) {
            const step = parent.get(cursor);
            if (!step) break;
            pathEdges.push(step.edge);
            pathNodes.push(step.prev);
            cursor = step.prev;
          }
          pathNodes.reverse();
          pathEdges.reverse();
          return { found: true, path: pathNodes, edges: pathEdges };
        }

        queue.push({ nodeId: nextId, d: current.d + 1 });
      }
    }

    return { found: false, path: [], edges: [] };
  }
}
