import { describe, expect, it } from 'vitest';
import type { EdgeKind } from '../domain/schemas.js';
import { type GraphEdgeRecord, RepoGraph } from './query.js';

function edge(
  srcId: string,
  dstId: string,
  kind: EdgeKind = 'calls',
  confidence = 1.0,
): GraphEdgeRecord {
  return {
    srcType: 'symbol',
    srcId,
    dstType: 'symbol',
    dstId,
    kind,
    confidence,
    meta: {},
  };
}

describe('RepoGraph query API', () => {
  it('handles cycles safely in neighbors, subgraph, trace, and shortestPath', () => {
    const graph = new RepoGraph([edge('A', 'B'), edge('B', 'C'), edge('C', 'A')]);

    expect(graph.neighbors('A', 'out').map((e) => e.dstId)).toEqual(['B']);
    expect(graph.neighbors('A', 'in').map((e) => e.srcId)).toEqual(['C']);
    expect(graph.neighbors('A', 'both')).toHaveLength(2);

    const sub = graph.subgraph(['A'], 10);
    expect(sub.nodes.sort()).toEqual(['A', 'B', 'C']);
    expect(sub.edges).toHaveLength(3);
    expect(sub.truncated).toBe(false);

    const tr = graph.trace('A', { maxDepth: 10 });
    expect(tr.visitedNodes).toEqual(['A', 'B', 'C']);
    expect(tr.depths).toEqual({ A: 0, B: 1, C: 2 });
    expect(tr.truncated).toBe(false);

    const sp = graph.shortestPath('A', 'C');
    expect(sp.found).toBe(true);
    expect(sp.path).toEqual(['A', 'B', 'C']);
  });

  it('handles diamond graphs and disconnected components', () => {
    const graph = new RepoGraph([
      edge('A', 'B', 'calls', 0.9),
      edge('A', 'C', 'calls', 0.8),
      edge('B', 'D', 'calls', 0.9),
      edge('C', 'D', 'calls', 0.8),
      edge('X', 'Y', 'imports', 1.0),
    ]);

    const sub = graph.subgraph(['A'], 2);
    expect(sub.nodes.sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(sub.edges).toHaveLength(4);

    const sp = graph.shortestPath('A', 'D');
    expect(sp.found).toBe(true);
    expect(sp.path).toEqual(['A', 'B', 'D']);

    const disconnected = graph.shortestPath('A', 'Y');
    expect(disconnected).toEqual({ found: false, path: [], edges: [] });
  });

  it('truncates and flags fan-out above cap, filters by confidence and kind, and respects depth limits', () => {
    const graph = new RepoGraph([
      edge('entry', 'n1', 'calls', 0.95),
      edge('entry', 'n2', 'calls', 0.9),
      edge('entry', 'n3', 'calls', 0.85),
      edge('entry', 'n4', 'calls', 0.4),
      edge('entry', 'n5', 'calls', 0.3),
      edge('n1', 'deep1', 'calls', 0.9),
      edge('deep1', 'deep2', 'calls', 0.9),
      edge('entry', 'imp1', 'imports', 1.0),
    ]);

    // Fan-out cap = 2, confidence >= 0.8, calls only, maxDepth = 2
    const tr = graph.trace('entry', {
      kinds: ['calls'],
      minConfidence: 0.8,
      fanOutCap: 2,
      maxDepth: 2,
    });

    expect(tr.truncated).toBe(true);
    expect(tr.truncatedNodes).toEqual(['entry']);
    expect(tr.visitedNodes).toEqual(['entry', 'n1', 'n2', 'deep1']);
    expect(tr.depths).toEqual({ entry: 0, n1: 1, n2: 1, deep1: 2 });
    // deep2 is at depth 3 -> excluded by maxDepth: 2
    expect(tr.visitedNodes).not.toContain('deep2');
    // imp1 excluded by kinds: ['calls']; n4/n5 excluded by minConfidence: 0.8
    expect(tr.visitedNodes).not.toContain('imp1');
    expect(tr.visitedNodes).not.toContain('n4');

    // Depth limit on shortestPath
    expect(graph.shortestPath('entry', 'deep2', { maxDepth: 2 }).found).toBe(false);
    expect(graph.shortestPath('entry', 'deep2', { maxDepth: 3 })).toMatchObject({
      found: true,
      path: ['entry', 'n1', 'deep1', 'deep2'],
    });
  });
});
