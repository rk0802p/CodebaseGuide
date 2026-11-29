import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from './client.js';
import {
  createRepo,
  getFilesByRepo,
  getLlmCache,
  getRepoById,
  insertEdges,
  insertSymbols,
  neighbors,
  upsertFiles,
  upsertLlmCache,
} from './repositories.js';
import { llmCache, repos } from './schema.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return cfg.testDatabaseUrl;
}

describe('repository data-access layer', () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    const testUrl = getTestUrl();
    await resetTestDatabase(testUrl);
    client = createDb(testUrl);
  });

  beforeEach(async () => {
    await client.db.delete(repos);
    await client.db.delete(llmCache);
  });

  afterAll(async () => {
    await client.close();
  });

  it('handles repo creation, lookup, and empty batch inputs', async () => {
    const repo = await createRepo(client.db, {
      url: 'https://github.com/octocat/repo',
      owner: 'octocat',
      name: 'repo',
      status: 'pending',
    });

    const fetched = await getRepoById(client.db, repo.id);
    expect(fetched?.name).toBe('repo');

    expect(await upsertFiles(client.db, repo.id, [])).toEqual([]);
    expect(await insertSymbols(client.db, [])).toEqual([]);
    expect(await insertEdges(client.db, [])).toEqual([]);
  });

  it('upserts files idempotently without duplicating rows', async () => {
    const repo = await createRepo(client.db, {
      url: 'https://github.com/octocat/upsert',
      owner: 'octocat',
      name: 'upsert',
      status: 'pending',
    });

    await upsertFiles(client.db, repo.id, [
      {
        path: 'src/a.ts',
        language: 'typescript',
        sizeBytes: 100,
        lineCount: 10,
        contentHash: 'hash-1',
        isTest: false,
        isGenerated: false,
      },
    ]);

    await upsertFiles(client.db, repo.id, [
      {
        path: 'src/a.ts',
        language: 'typescript',
        sizeBytes: 150,
        lineCount: 15,
        contentHash: 'hash-2',
        isTest: false,
        isGenerated: false,
      },
    ]);

    const allFiles = await getFilesByRepo(client.db, repo.id);
    expect(allFiles).toHaveLength(1);
    expect(allFiles[0]?.contentHash).toBe('hash-2');
    expect(allFiles[0]?.lineCount).toBe(15);
  });

  it('inserts large batches (>= 5,000 rows) cleanly in chunks', async () => {
    const repo = await createRepo(client.db, {
      url: 'https://github.com/octocat/large-batch',
      owner: 'octocat',
      name: 'large-batch',
      status: 'pending',
    });

    const [file] = await upsertFiles(client.db, repo.id, [
      {
        path: 'src/big.ts',
        language: 'typescript',
        sizeBytes: 50_000,
        lineCount: 5_000,
        contentHash: 'big-hash',
        isTest: false,
        isGenerated: false,
      },
    ]);
    if (!file) throw new Error('Expected file');

    const batch = Array.from({ length: 5_000 }, (_, i) => ({
      fileId: file.id,
      name: `fn_${i}`,
      qualifiedName: `big.fn_${i}`,
      kind: 'function',
      startLine: i + 1,
      endLine: i + 1,
      exported: false,
    }));

    const inserted = await insertSymbols(client.db, batch);
    expect(inserted).toHaveLength(5_000);
  });

  it('queries neighbor edges by direction and kind, and caches LLM responses', async () => {
    const repo = await createRepo(client.db, {
      url: 'https://github.com/octocat/graph',
      owner: 'octocat',
      name: 'graph',
      status: 'pending',
    });

    await insertEdges(client.db, [
      {
        repoId: repo.id,
        srcType: 'file',
        srcId: 'a.ts',
        dstType: 'file',
        dstId: 'b.ts',
        kind: 'imports',
        confidence: 1,
        meta: {},
      },
      {
        repoId: repo.id,
        srcType: 'file',
        srcId: 'c.ts',
        dstType: 'file',
        dstId: 'a.ts',
        kind: 'calls',
        confidence: 0.8,
        meta: {},
      },
    ]);

    const out = await neighbors(client.db, {
      repoId: repo.id,
      nodeId: 'a.ts',
      direction: 'out',
      limit: 50,
    });
    expect(out).toHaveLength(1);
    expect(out[0]?.dstId).toBe('b.ts');

    const incomingCalls = await neighbors(client.db, {
      repoId: repo.id,
      nodeId: 'a.ts',
      direction: 'in',
      kinds: ['calls'],
      limit: 50,
    });
    expect(incomingCalls).toHaveLength(1);
    expect(incomingCalls[0]?.srcId).toBe('c.ts');

    await upsertLlmCache(client.db, {
      cacheKey: 'k-1',
      promptVersion: 'v1',
      modelClass: 'bulk',
      provider: 'ollama',
      model: 'llama3.2',
      responseText: 'hello',
      inputTokens: 5,
      outputTokens: 2,
    });
    const hit = await getLlmCache(client.db, 'k-1');
    expect(hit?.responseText).toBe('hello');
  });
});
