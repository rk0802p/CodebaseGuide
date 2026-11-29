import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from './client.js';
import { chunks, files, modules, repos } from './schema.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return cfg.testDatabaseUrl;
}

function makeUnitVector(dim: number, hotIndex: number): number[] {
  const vec = new Array<number>(dim).fill(0);
  vec[hotIndex] = 1;
  return vec;
}

describe('modules and chunks tables', () => {
  let client: DatabaseClient;
  let dim: number;

  beforeAll(async () => {
    const cfg = loadConfig();
    dim = cfg.expectedEmbeddingDim;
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

  it('inserts modules and chunks and supports vector nearest-neighbor and FTS queries', async () => {
    const [repo] = await client.db
      .insert(repos)
      .values({ url: 'https://github.com/octocat/vec', owner: 'octocat', name: 'vec' })
      .returning();
    if (!repo) throw new Error('Expected repo');

    const [file] = await client.db
      .insert(files)
      .values({
        repoId: repo.id,
        path: 'src/auth/login.ts',
        language: 'typescript',
        sizeBytes: 200,
        lineCount: 25,
        contentHash: 'file-h1',
      })
      .returning();
    if (!file) throw new Error('Expected file');

    const [mod] = await client.db
      .insert(modules)
      .values({
        repoId: repo.id,
        name: 'auth',
        centrality: 0.9,
        memberFileIds: [file.id],
      })
      .returning();
    expect(mod?.name).toBe('auth');

    const vecA = makeUnitVector(dim, 0);
    const vecB = makeUnitVector(dim, 1);

    await client.db.insert(chunks).values([
      {
        repoId: repo.id,
        fileId: file.id,
        startLine: 1,
        endLine: 10,
        text: 'export function loginUser(email: string) { return true; }',
        contentHash: 'chunk-login',
        embedding: vecA,
        tsv: sql`to_tsvector('english', 'loginUser login user email')`,
      },
      {
        repoId: repo.id,
        fileId: file.id,
        startLine: 11,
        endLine: 20,
        text: 'export function logoutUser() { return false; }',
        contentHash: 'chunk-logout',
        embedding: vecB,
        tsv: sql`to_tsvector('english', 'logoutUser logout user')`,
      },
    ]);

    // Vector nearest-neighbor query
    const queryVecLit = `[${vecA.join(',')}]`;
    const vecRes = await client.pool.query<{ content_hash: string }>(
      'SELECT content_hash FROM chunks WHERE repo_id = $1 ORDER BY embedding <=> $2::vector LIMIT 1',
      [repo.id, queryVecLit],
    );
    expect(vecRes.rows[0]?.content_hash).toBe('chunk-login');

    // FTS query
    const ftsRes = await client.pool.query<{ content_hash: string }>(
      `SELECT content_hash FROM chunks WHERE repo_id = $1 AND tsv @@ plainto_tsquery('english', 'login')`,
      [repo.id],
    );
    expect(ftsRes.rows.map((r) => r.content_hash)).toEqual(['chunk-login']);

    // Verify GIN and HNSW indexes exist and are used when seqscan is disabled
    const idxRes = await client.pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'chunks'",
    );
    const idxNames = idxRes.rows.map((r) => r.indexname);
    expect(idxNames).toContain('chunks_tsv_gin_idx');
    expect(idxNames).toContain('chunks_embedding_hnsw_idx');

    const planClient = await client.pool.connect();
    try {
      await planClient.query('BEGIN');
      await planClient.query('SET LOCAL enable_seqscan = off');
      const explainVec = await planClient.query<{ 'QUERY PLAN': string }>(
        'EXPLAIN SELECT id FROM chunks ORDER BY embedding <=> $1::vector LIMIT 1',
        [queryVecLit],
      );
      const explainFts = await planClient.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM chunks WHERE tsv @@ plainto_tsquery('english', 'login')`,
      );
      await planClient.query('COMMIT');

      expect(explainVec.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(
        'chunks_embedding_hnsw_idx',
      );
      expect(explainFts.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(
        'chunks_tsv_gin_idx',
      );
    } finally {
      planClient.release();
    }
  });
});
