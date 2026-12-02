import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, upsertFiles } from '../db/repositories.js';
import { chunks as chunksTable } from '../db/schema.js';
import { chunkFile } from './chunker.js';
import { persistChunks } from './persist-chunks.js';

describe('persistChunks', () => {
  let dbClient: DatabaseClient;
  let testDatabaseUrl: string;
  let embeddingDim: number;

  beforeAll(async () => {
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

  it('is idempotent on re-run and preserves embeddings of unchanged chunks when one function is edited', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/chunk-persist',
      owner: 'example',
      name: 'chunk-persist',
      status: 'pending',
    });

    const [file] = await upsertFiles(dbClient.db, repo.id, [
      {
        path: 'src/math.ts',
        language: 'ts',
        sizeBytes: 300,
        lineCount: 12,
        contentHash: 'a'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
    ]);
    if (!file) {
      throw new Error('Expected file row');
    }

    const sourceV1 = [
      'export function alpha(value: number): number {',
      '  const doubled = value * 2;',
      '  const offset = doubled + 10;',
      '  return offset;',
      '}',
      '',
      'export function beta(value: number): number {',
      '  const tripled = value * 3;',
      '  const offset = tripled + 20;',
      '  return offset;',
      '}',
    ].join('\n');

    const chunksV1 = await chunkFile(
      { filePath: 'src/math.ts', source: sourceV1, language: 'ts' },
      { minChunkChars: 40, maxChunkChars: 500 },
    );
    expect(chunksV1.length).toBe(2);

    const firstResult = await persistChunks(dbClient.db, {
      repoId: repo.id,
      files: [{ fileId: file.id, chunks: chunksV1 }],
    });
    expect(firstResult).toEqual({ inserted: 2, kept: 0, updated: 0, deleted: 0 });

    // Attach fake embeddings to both persisted chunks
    const fakeVector = Array.from({ length: embeddingDim }, (_, idx) => (idx === 0 ? 1 : 0));
    await dbClient.db
      .update(chunksTable)
      .set({ embedding: fakeVector })
      .where(eq(chunksTable.repoId, repo.id));

    // Re-run with identical chunks -> complete no-op, embeddings preserved
    const rerunResult = await persistChunks(dbClient.db, {
      repoId: repo.id,
      files: [{ fileId: file.id, chunks: chunksV1 }],
    });
    expect(rerunResult).toEqual({ inserted: 0, kept: 2, updated: 0, deleted: 0 });

    // Edit only beta (same line count, so alpha's lines and contentHash remain identical)
    const sourceV2 = [
      'export function alpha(value: number): number {',
      '  const doubled = value * 2;',
      '  const offset = doubled + 10;',
      '  return offset;',
      '}',
      '',
      'export function beta(value: number): number {',
      '  const quadrupled = value * 4;',
      '  const offset = quadrupled + 99;',
      '  return offset;',
      '}',
    ].join('\n');

    const chunksV2 = await chunkFile(
      { filePath: 'src/math.ts', source: sourceV2, language: 'ts' },
      { minChunkChars: 40, maxChunkChars: 500 },
    );
    expect(chunksV2.length).toBe(2);

    const editResult = await persistChunks(dbClient.db, {
      repoId: repo.id,
      files: [{ fileId: file.id, chunks: chunksV2 }],
    });
    expect(editResult).toEqual({ inserted: 1, kept: 1, updated: 0, deleted: 1 });

    const persistedRows = await dbClient.db
      .select()
      .from(chunksTable)
      .where(eq(chunksTable.fileId, file.id));
    expect(persistedRows.length).toBe(2);

    const alphaRow = persistedRows.find((r) => r.text.includes('function alpha'));
    const betaRow = persistedRows.find((r) => r.text.includes('function beta'));

    // Alpha kept its embedding; beta is newly inserted with null embedding
    expect(alphaRow?.embedding).not.toBeNull();
    expect(alphaRow?.embedding?.[0]).toBe(1);
    expect(betaRow?.embedding).toBeNull();
  });
});
