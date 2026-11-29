import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from './client.js';
import { edges, files, repos, symbols } from './schema.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return cfg.testDatabaseUrl;
}

describe('symbols and edges tables', () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    const testUrl = getTestUrl();
    await resetTestDatabase(testUrl);
    client = createDb(testUrl);
  });

  beforeEach(async () => {
    await client.db.delete(repos);
  });

  afterAll(async () => {
    await client.close();
  });

  it('rejects symbols where start_line > end_line or start_line < 1', async () => {
    const [repo] = await client.db
      .insert(repos)
      .values({ url: 'https://github.com/octocat/sym', owner: 'octocat', name: 'sym' })
      .returning();
    if (!repo) throw new Error('Expected repo');

    const [file] = await client.db
      .insert(files)
      .values({
        repoId: repo.id,
        path: 'src/a.ts',
        language: 'typescript',
        sizeBytes: 100,
        lineCount: 20,
        contentHash: 'h1',
      })
      .returning();
    if (!file) throw new Error('Expected file');

    await expect(
      client.db.insert(symbols).values({
        fileId: file.id,
        name: 'badRange',
        qualifiedName: 'badRange',
        kind: 'function',
        startLine: 15,
        endLine: 10,
        exported: true,
      }),
    ).rejects.toThrow();

    await expect(
      client.db.insert(symbols).values({
        fileId: file.id,
        name: 'zeroStart',
        qualifiedName: 'zeroStart',
        kind: 'function',
        startLine: 0,
        endLine: 5,
        exported: false,
      }),
    ).rejects.toThrow();
  });

  it('rejects edges where confidence is outside [0, 1]', async () => {
    const [repo] = await client.db
      .insert(repos)
      .values({ url: 'https://github.com/octocat/edge', owner: 'octocat', name: 'edge' })
      .returning();
    if (!repo) throw new Error('Expected repo');

    await expect(
      client.db.insert(edges).values({
        repoId: repo.id,
        srcType: 'file',
        srcId: 'f1',
        dstType: 'file',
        dstId: 'f2',
        kind: 'imports',
        confidence: 1.5,
      }),
    ).rejects.toThrow();

    await expect(
      client.db.insert(edges).values({
        repoId: repo.id,
        srcType: 'file',
        srcId: 'f1',
        dstType: 'file',
        dstId: 'f2',
        kind: 'imports',
        confidence: -0.1,
      }),
    ).rejects.toThrow();
  });

  it('has indexes on (repo_id, kind), src_id, and dst_id on edges', async () => {
    const res = await client.pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'edges'",
    );
    const names = res.rows.map((r) => r.indexname);
    expect(names).toContain('edges_repo_id_kind_idx');
    expect(names).toContain('edges_src_id_idx');
    expect(names).toContain('edges_dst_id_idx');
  });
});
