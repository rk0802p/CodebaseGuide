import { describe, expect, it } from 'vitest';
import type { FtsSearchHit } from './fts.js';
import { fuseRrf } from './hybrid-rrf.js';
import type { VectorSearchHit } from './vector-search.js';

function makeFtsHit(id: string, score: number): FtsSearchHit {
  return {
    chunkId: id,
    fileId: `file-${id}`,
    filePath: `src/${id}.ts`,
    symbolId: null,
    startLine: 1,
    endLine: 5,
    text: `// path: src/${id}.ts  // symbol: ${id}  // lines: 1-5\nexport const ${id} = 1;`,
    contentHash: `hash-${id}`,
    score,
  };
}

function makeVectorHit(id: string, distance: number): VectorSearchHit {
  return {
    chunkId: id,
    fileId: `file-${id}`,
    filePath: `src/${id}.ts`,
    symbolId: null,
    startLine: 1,
    endLine: 5,
    text: `// path: src/${id}.ts  // symbol: ${id}  // lines: 1-5\nexport const ${id} = 1;`,
    contentHash: `hash-${id}`,
    distance,
    score: 1 - distance,
  };
}

describe('fuseRrf (hybrid fusion)', () => {
  it('fuses known FTS and vector rankings into expected order and merges duplicates', () => {
    // FTS order: c1 (rank 1), c2 (rank 2), c3 (rank 3)
    // Vector order: c2 (rank 1), c4 (rank 2), c1 (rank 3)
    // With k=60, weights=1:
    // c2 = 1/62 + 1/61 ≈ 0.032522
    // c1 = 1/61 + 1/63 ≈ 0.032266
    // c4 = 1/62       ≈ 0.016129
    // c3 = 1/63       ≈ 0.015873
    const fts = [makeFtsHit('c1', 0.9), makeFtsHit('c2', 0.5), makeFtsHit('c3', 0.2)];
    const vec = [makeVectorHit('c2', 0.1), makeVectorHit('c4', 0.2), makeVectorHit('c1', 0.3)];

    const fused = fuseRrf(fts, vec, { k: 60 });
    expect(fused.map((h) => h.chunkId)).toEqual(['c2', 'c1', 'c4', 'c3']);

    const c2 = fused.find((h) => h.chunkId === 'c2');
    expect(c2?.sources).toEqual(['fts', 'vector']);
    expect(c2?.ftsRank).toBe(2);
    expect(c2?.vectorRank).toBe(1);
    expect(c2?.rrfScore).toBeCloseTo(1 / 62 + 1 / 61, 8);
  });

  it('respects configurable weights, k, limit, and deduplicates within a source', () => {
    const fts = [makeFtsHit('a', 0.9), makeFtsHit('a', 0.8), makeFtsHit('b', 0.5)];
    const vec = [makeVectorHit('b', 0.05)];

    const vectorHeavy = fuseRrf(fts, vec, { k: 10, ftsWeight: 1, vectorWeight: 5 });
    // b: 1/(10+2) + 5/(10+1) = 1/12 + 5/11 ≈ 0.5378
    // a: 1/(10+1) = 1/11 ≈ 0.0909
    expect(vectorHeavy.map((h) => h.chunkId)).toEqual(['b', 'a']);

    const limited = fuseRrf(fts, vec, { limit: 1 });
    expect(limited.length).toBe(1);
  });

  it('works cleanly when one or both sources are empty', () => {
    const ftsOnly = fuseRrf([makeFtsHit('x', 0.8)], []);
    expect(ftsOnly.map((h) => h.chunkId)).toEqual(['x']);
    expect(ftsOnly[0]?.sources).toEqual(['fts']);
    expect(ftsOnly[0]?.vectorRank).toBeNull();

    const vecOnly = fuseRrf([], [makeVectorHit('y', 0.1)]);
    expect(vecOnly.map((h) => h.chunkId)).toEqual(['y']);
    expect(vecOnly[0]?.sources).toEqual(['vector']);
    expect(vecOnly[0]?.ftsRank).toBeNull();

    expect(fuseRrf([], [])).toEqual([]);
  });
});
