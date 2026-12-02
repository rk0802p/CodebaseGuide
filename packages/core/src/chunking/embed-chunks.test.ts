import { eq, isNotNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, upsertFiles } from '../db/repositories.js';
import { chunks as chunksTable } from '../db/schema.js';
import { type Embedder, EmbeddingError } from '../llm/embedder.js';
import { FakeEmbedder } from '../llm/fake.js';
import { chunkFile } from './chunker.js';
import { embedRepoChunks } from './embed-chunks.js';
import { persistChunks } from './persist-chunks.js';

describe('embedRepoChunks', () => {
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

  async function seedRepoWithThreeChunks() {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/embed-test',
      owner: 'example',
      name: 'embed-test',
      status: 'pending',
    });
    const [file] = await upsertFiles(dbClient.db, repo.id, [
      {
        path: 'src/ops.ts',
        language: 'ts',
        sizeBytes: 400,
        lineCount: 18,
        contentHash: 'b'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
    ]);
    if (!file) {
      throw new Error('Expected file row');
    }

    const source = [
      'export function fnOne(x: number): number {',
      '  const a = x + 1;',
      '  return a * 2;',
      '}',
      '',
      'export function fnTwo(x: number): number {',
      '  const b = x + 2;',
      '  return b * 3;',
      '}',
      '',
      'export function fnThree(x: number): number {',
      '  const c = x + 3;',
      '  return c * 4;',
      '}',
    ].join('\n');

    const fileChunks = await chunkFile(
      { filePath: 'src/ops.ts', source, language: 'ts' },
      { minChunkChars: 30, maxChunkChars: 500 },
    );
    expect(fileChunks.length).toBe(3);

    await persistChunks(dbClient.db, {
      repoId: repo.id,
      files: [{ fileId: file.id, chunks: fileChunks }],
    });

    return { repo, file, fileChunks };
  }

  it('embeds only missing chunks and is a no-op on re-run', async () => {
    const { repo } = await seedRepoWithThreeChunks();
    const fakeEmbedder = new FakeEmbedder(embeddingDim);

    const first = await embedRepoChunks(dbClient.db, {
      repoId: repo.id,
      embedder: fakeEmbedder,
      expectedDimension: embeddingDim,
    });
    expect(first).toEqual({ totalMissing: 3, embedded: 3, cacheHits: 0, batches: 1 });
    expect(fakeEmbedder.callCount).toBe(1);
    expect(fakeEmbedder.embeddedTexts.length).toBe(3);

    const second = await embedRepoChunks(dbClient.db, {
      repoId: repo.id,
      embedder: fakeEmbedder,
      expectedDimension: embeddingDim,
    });
    expect(second).toEqual({ totalMissing: 0, embedded: 0, cacheHits: 0, batches: 0 });
    expect(fakeEmbedder.callCount).toBe(1);
  });

  it('resumes cleanly after mid-way crash without re-embedding completed batches', async () => {
    const { repo } = await seedRepoWithThreeChunks();
    const baseEmbedder = new FakeEmbedder(embeddingDim);
    let callCount = 0;
    const crashingEmbedder: Embedder = {
      dimension: embeddingDim,
      async embed(texts) {
        callCount++;
        if (callCount === 2) {
          throw new Error('Simulated transient provider crash');
        }
        return baseEmbedder.embed(texts);
      },
    };

    await expect(
      embedRepoChunks(dbClient.db, {
        repoId: repo.id,
        embedder: crashingEmbedder,
        expectedDimension: embeddingDim,
        batchSize: 2,
      }),
    ).rejects.toThrow('Simulated transient provider crash');

    // Batch 1 (2 chunks) was committed before the crash
    const afterCrash = await dbClient.db
      .select({ id: chunksTable.id })
      .from(chunksTable)
      .where(isNotNull(chunksTable.embedding));
    expect(afterCrash.length).toBe(2);

    // Resume with healthy embedder -> only the remaining 1 chunk is embedded
    const resumed = await embedRepoChunks(dbClient.db, {
      repoId: repo.id,
      embedder: baseEmbedder,
      expectedDimension: embeddingDim,
      batchSize: 2,
    });
    expect(resumed).toEqual({ totalMissing: 1, embedded: 1, cacheHits: 0, batches: 1 });

    const finalEmbedded = await dbClient.db
      .select({ id: chunksTable.id })
      .from(chunksTable)
      .where(eq(chunksTable.repoId, repo.id));
    expect(finalEmbedded.length).toBe(3);
    expect(baseEmbedder.embeddedTexts.length).toBe(3);
  });

  it('aborts early on dimension mismatch before calling embedder', async () => {
    const { repo } = await seedRepoWithThreeChunks();
    let called = false;
    const badEmbedder: Embedder = {
      dimension: embeddingDim + 1,
      async embed(texts) {
        called = true;
        return texts.map(() => []);
      },
    };

    await expect(
      embedRepoChunks(dbClient.db, {
        repoId: repo.id,
        embedder: badEmbedder,
        expectedDimension: embeddingDim,
      }),
    ).rejects.toThrow(EmbeddingError);
    expect(called).toBe(false);
  });
});
