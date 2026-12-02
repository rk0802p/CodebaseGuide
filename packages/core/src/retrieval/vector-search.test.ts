import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chunkFile } from '../chunking/chunker.js';
import { embedRepoChunks } from '../chunking/embed-chunks.js';
import { persistChunks } from '../chunking/persist-chunks.js';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, upsertFiles } from '../db/repositories.js';
import type { Embedder } from '../llm/embedder.js';
import { searchChunksByTextVector, searchChunksVector } from './vector-search.js';

function makeBasisVector(dim: number, weights: Record<number, number>): number[] {
  const vec = new Array<number>(dim).fill(0);
  for (const [idxStr, val] of Object.entries(weights)) {
    const idx = Number(idxStr);
    if (idx >= 0 && idx < dim) {
      vec[idx] = val;
    }
  }
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  return norm > 0 ? vec.map((v) => v / norm) : vec;
}

describe('pgvector similarity search', () => {
  let dbClient: DatabaseClient;
  let testDatabaseUrl: string;
  let embeddingDim: number;

  beforeAll(() => {
    const config = loadConfig(process.env);
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required');
    }
    testDatabaseUrl = config.testDatabaseUrl;
    embeddingDim = config.expectedEmbeddingDim;
    dbClient = createDb(testDatabaseUrl);
  });

  beforeEach(async () => {
    await resetTestDatabase(testDatabaseUrl);
  });

  afterAll(async () => {
    await dbClient.close();
  });

  it('returns nearest neighbors in crafted vector order, isolates repos, and returns empty on empty repo', async () => {
    const repoA = await createRepo(dbClient.db, {
      url: 'https://github.com/example/vec-a',
      owner: 'example',
      name: 'vec-a',
      status: 'pending',
    });
    const repoB = await createRepo(dbClient.db, {
      url: 'https://github.com/example/vec-b',
      owner: 'example',
      name: 'vec-b',
      status: 'pending',
    });
    const emptyRepo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/vec-empty',
      owner: 'example',
      name: 'vec-empty',
      status: 'pending',
    });

    const [fileA] = await upsertFiles(dbClient.db, repoA.id, [
      {
        path: 'src/handlers.ts',
        language: 'ts',
        sizeBytes: 300,
        lineCount: 15,
        contentHash: '1'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
    ]);
    const [fileB] = await upsertFiles(dbClient.db, repoB.id, [
      {
        path: 'src/other.ts',
        language: 'ts',
        sizeBytes: 200,
        lineCount: 5,
        contentHash: '2'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
    ]);
    if (!fileA || !fileB) {
      throw new Error('Expected files');
    }

    const sourceA = [
      'export function authHandler(): string {',
      '  const status = "authenticated";',
      '  return status;',
      '}',
      '',
      'export function sessionHelper(): string {',
      '  const status = "session";',
      '  return status;',
      '}',
      '',
      'export function billingTax(): number {',
      '  const rate = 0.08;',
      '  return rate;',
      '}',
    ].join('\n');

    const chunksA = await chunkFile(
      { filePath: 'src/handlers.ts', source: sourceA, language: 'ts' },
      { minChunkChars: 30, maxChunkChars: 500 },
    );
    expect(chunksA.length).toBe(3);

    const chunksB = await chunkFile({
      filePath: 'src/other.ts',
      source: 'export function secretAuth(): string { return "repo-b"; }',
      language: 'ts',
    });

    await persistChunks(dbClient.db, {
      repoId: repoA.id,
      files: [{ fileId: fileA.id, chunks: chunksA }],
    });
    await persistChunks(dbClient.db, {
      repoId: repoB.id,
      files: [{ fileId: fileB.id, chunks: chunksB }],
    });

    const craftedEmbedder: Embedder = {
      dimension: embeddingDim,
      async embed(texts) {
        return texts.map((text) => {
          if (text.includes('authHandler') || text === 'auth query') {
            return makeBasisVector(embeddingDim, { 0: 1 });
          }
          if (text.includes('sessionHelper')) {
            return makeBasisVector(embeddingDim, { 0: 0.7, 1: 0.7 });
          }
          if (text.includes('secretAuth')) {
            return makeBasisVector(embeddingDim, { 0: 1 });
          }
          return makeBasisVector(embeddingDim, { 2: 1 });
        });
      },
    };

    await embedRepoChunks(dbClient.db, {
      repoId: repoA.id,
      embedder: craftedEmbedder,
      expectedDimension: embeddingDim,
    });
    await embedRepoChunks(dbClient.db, {
      repoId: repoB.id,
      embedder: craftedEmbedder,
      expectedDimension: embeddingDim,
    });

    // Query repoA with top-k = 2
    const hitsA = await searchChunksByTextVector(dbClient.db, {
      repoId: repoA.id,
      query: 'auth query',
      embedder: craftedEmbedder,
      limit: 2,
    });
    expect(hitsA.length).toBe(2);
    expect(hitsA[0]?.text).toContain('authHandler');
    expect(hitsA[1]?.text).toContain('sessionHelper');
    expect(hitsA.every((h) => h.filePath === 'src/handlers.ts')).toBe(true);
    expect((hitsA[0]?.score ?? 0) > (hitsA[1]?.score ?? 0)).toBe(true);

    // Empty repo returns empty even when querying with a valid vector
    const emptyHits = await searchChunksVector(dbClient.db, {
      repoId: emptyRepo.id,
      queryVector: makeBasisVector(embeddingDim, { 0: 1 }),
      expectedDimension: embeddingDim,
    });
    expect(emptyHits).toEqual([]);
  });
});
