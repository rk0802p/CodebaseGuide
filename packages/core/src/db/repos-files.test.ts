import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from './client.js';
import { files, repos } from './schema.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return cfg.testDatabaseUrl;
}

describe('repos and files tables', () => {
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

  it('inserts and selects repos and files', async () => {
    const [repo] = await client.db
      .insert(repos)
      .values({
        url: 'https://github.com/octocat/hello-world',
        owner: 'octocat',
        name: 'hello-world',
        defaultBranch: 'main',
        indexedSha: 'a1b2c3d',
        status: 'done',
      })
      .returning();

    expect(repo).toBeDefined();
    if (!repo) throw new Error('Expected repo');

    const [file] = await client.db
      .insert(files)
      .values({
        repoId: repo.id,
        path: 'src/index.ts',
        language: 'typescript',
        sizeBytes: 120,
        lineCount: 10,
        contentHash: 'sha256-abc',
        isTest: false,
        isGenerated: false,
      })
      .returning();

    expect(file?.repoId).toBe(repo.id);
    expect(file?.path).toBe('src/index.ts');

    const rows = await client.db.select().from(files).where(eq(files.repoId, repo.id));
    expect(rows).toHaveLength(1);
  });

  it('rejects duplicate (repo_id, path) on files', async () => {
    const [repo] = await client.db
      .insert(repos)
      .values({
        url: 'https://github.com/octocat/dup-test',
        owner: 'octocat',
        name: 'dup-test',
      })
      .returning();
    if (!repo) throw new Error('Expected repo');

    await client.db.insert(files).values({
      repoId: repo.id,
      path: 'src/app.ts',
      language: 'typescript',
      sizeBytes: 50,
      lineCount: 5,
      contentHash: 'hash1',
    });

    await expect(
      client.db.insert(files).values({
        repoId: repo.id,
        path: 'src/app.ts',
        language: 'typescript',
        sizeBytes: 60,
        lineCount: 6,
        contentHash: 'hash2',
      }),
    ).rejects.toThrow();
  });

  it('cascade deletes files when parent repo is deleted', async () => {
    const [repo] = await client.db
      .insert(repos)
      .values({
        url: 'https://github.com/octocat/cascade-test',
        owner: 'octocat',
        name: 'cascade-test',
      })
      .returning();
    if (!repo) throw new Error('Expected repo');

    await client.db.insert(files).values({
      repoId: repo.id,
      path: 'src/main.ts',
      language: 'typescript',
      sizeBytes: 42,
      lineCount: 3,
      contentHash: 'hash-cascade',
    });

    await client.db.delete(repos).where(eq(repos.id, repo.id));

    const remaining = await client.db.select().from(files).where(eq(files.repoId, repo.id));
    expect(remaining).toHaveLength(0);
  });
});
