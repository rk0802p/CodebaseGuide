import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chunkFile } from '../chunking/chunker.js';
import { persistChunks } from '../chunking/persist-chunks.js';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, upsertFiles } from '../db/repositories.js';
import {
  populateChunkTsvectors,
  searchChunksFts,
  splitCodeIdentifier,
  tokenizeForSearch,
} from './fts.js';

describe('code-aware full-text search', () => {
  let dbClient: DatabaseClient;
  let testDatabaseUrl: string;

  beforeAll(() => {
    const config = loadConfig(process.env);
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required');
    }
    testDatabaseUrl = config.testDatabaseUrl;
    dbClient = createDb(testDatabaseUrl);
  });

  beforeEach(async () => {
    await resetTestDatabase(testDatabaseUrl);
  });

  afterAll(async () => {
    await dbClient.close();
  });

  it('tokenizes camelCase, PascalCase, and snake_case while keeping original identifiers', () => {
    expect(splitCodeIdentifier('loginUser')).toEqual(['loginuser', 'login', 'user']);
    expect(splitCodeIdentifier('handle_login')).toEqual(['handle_login', 'handle', 'login']);
    expect(splitCodeIdentifier('HTTPServer')).toEqual(['httpserver', 'http', 'server']);

    const tokenized = tokenizeForSearch('async function loginUser() { return handle_login(); }');
    expect(tokenized).toContain('loginuser');
    expect(tokenized).toContain('login');
    expect(tokenized).toContain('user');
    expect(tokenized).toContain('handle_login');
    expect(tokenized).toContain('handle');
  });

  it('finds loginUser and handle_login for query "login" with sane ranking and repo isolation', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/fts-repo',
      owner: 'example',
      name: 'fts-repo',
      status: 'pending',
    });
    const otherRepo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/fts-other',
      owner: 'example',
      name: 'fts-other',
      status: 'pending',
    });

    const [authFile, pyFile, mathFile] = await upsertFiles(dbClient.db, repo.id, [
      {
        path: 'src/auth.ts',
        language: 'ts',
        sizeBytes: 300,
        lineCount: 12,
        contentHash: 'c'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
      {
        path: 'app/routes.py',
        language: 'python',
        sizeBytes: 300,
        lineCount: 10,
        contentHash: 'd'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
      {
        path: 'src/math.ts',
        language: 'ts',
        sizeBytes: 200,
        lineCount: 6,
        contentHash: 'e'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
    ]);
    const [otherFile] = await upsertFiles(dbClient.db, otherRepo.id, [
      {
        path: 'src/secret.ts',
        language: 'ts',
        sizeBytes: 200,
        lineCount: 5,
        contentHash: 'f'.repeat(64),
        isTest: false,
        isGenerated: false,
      },
    ]);
    if (!authFile || !pyFile || !mathFile || !otherFile) {
      throw new Error('Expected seeded files');
    }

    const tsAuthSource = [
      'export function loginUser(username: string, password: string): boolean {',
      '  const normalized = username.trim().toLowerCase();',
      '  return normalized.length > 0 && password.length > 0;',
      '}',
    ].join('\n');

    const pyRouteSource = [
      'def handle_login(request):',
      '    token = request.get("token")',
      '    return {"ok": bool(token)}',
    ].join('\n');

    const mathSource = [
      'export function addNumbers(a: number, b: number): number {',
      '  return a + b;',
      '}',
    ].join('\n');

    const otherSource = 'export function loginUser(): string { return "other-repo"; }';

    await persistChunks(dbClient.db, {
      repoId: repo.id,
      files: [
        {
          fileId: authFile.id,
          chunks: await chunkFile({
            filePath: 'src/auth.ts',
            source: tsAuthSource,
            language: 'ts',
          }),
        },
        {
          fileId: pyFile.id,
          chunks: await chunkFile({
            filePath: 'app/routes.py',
            source: pyRouteSource,
            language: 'python',
          }),
        },
        {
          fileId: mathFile.id,
          chunks: await chunkFile({
            filePath: 'src/math.ts',
            source: mathSource,
            language: 'ts',
          }),
        },
      ],
    });
    await persistChunks(dbClient.db, {
      repoId: otherRepo.id,
      files: [
        {
          fileId: otherFile.id,
          chunks: await chunkFile({
            filePath: 'src/secret.ts',
            source: otherSource,
            language: 'ts',
          }),
        },
      ],
    });

    const populated = await populateChunkTsvectors(dbClient.db, { repoId: repo.id });
    expect(populated).toBe(3);
    await populateChunkTsvectors(dbClient.db, { repoId: otherRepo.id });

    const hits = await searchChunksFts(dbClient.db, { repoId: repo.id, query: 'login' });
    expect(hits.length).toBe(2);
    const paths = hits.map((h) => h.filePath).sort();
    expect(paths).toEqual(['app/routes.py', 'src/auth.ts']);
    expect(hits.every((h) => h.score > 0)).toBe(true);

    // Exact identifier query also works
    const exactHits = await searchChunksFts(dbClient.db, { repoId: repo.id, query: 'loginUser' });
    expect(exactHits.length).toBe(1);
    expect(exactHits[0]?.filePath).toBe('src/auth.ts');

    // SQL-injection-like input is safely parameterized and does not error or drop tables
    const injectionHits = await searchChunksFts(dbClient.db, {
      repoId: repo.id,
      query: "login'; DROP TABLE chunks; --",
    });
    expect(Array.isArray(injectionHits)).toBe(true);
  });
});
