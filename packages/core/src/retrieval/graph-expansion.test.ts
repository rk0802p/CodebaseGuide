import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chunkFile } from '../chunking/chunker.js';
import { persistChunks } from '../chunking/persist-chunks.js';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, insertEdges, insertSymbols, upsertFiles } from '../db/repositories.js';
import { expandHitsWithGraph } from './graph-expansion.js';
import type { HybridSearchHit } from './hybrid-rrf.js';

describe('expandHitsWithGraph', () => {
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

  it('expands seed hits with callers, callees, and tests while filtering low confidence, cycles, and budget', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/expand-repo',
      owner: 'example',
      name: 'expand-repo',
      status: 'pending',
    });

    const [seedFile, callerFile, calleeFile, testFile, lowConfFile] = await upsertFiles(
      dbClient.db,
      repo.id,
      [
        {
          path: 'src/auth.ts',
          language: 'ts',
          sizeBytes: 200,
          lineCount: 5,
          contentHash: '1'.repeat(64),
          isTest: false,
          isGenerated: false,
        },
        {
          path: 'src/routes.ts',
          language: 'ts',
          sizeBytes: 200,
          lineCount: 5,
          contentHash: '2'.repeat(64),
          isTest: false,
          isGenerated: false,
        },
        {
          path: 'src/crypto.ts',
          language: 'ts',
          sizeBytes: 200,
          lineCount: 5,
          contentHash: '3'.repeat(64),
          isTest: false,
          isGenerated: false,
        },
        {
          path: 'tests/auth.test.ts',
          language: 'ts',
          sizeBytes: 200,
          lineCount: 5,
          contentHash: '4'.repeat(64),
          isTest: true,
          isGenerated: false,
        },
        {
          path: 'src/guess.ts',
          language: 'ts',
          sizeBytes: 200,
          lineCount: 5,
          contentHash: '5'.repeat(64),
          isTest: false,
          isGenerated: false,
        },
      ],
    );
    if (!seedFile || !callerFile || !calleeFile || !testFile || !lowConfFile) {
      throw new Error('Expected files');
    }

    const [seedSym, callerSym, calleeSym, lowSym] = await insertSymbols(dbClient.db, [
      {
        fileId: seedFile.id,
        name: 'verifyUser',
        qualifiedName: 'verifyUser',
        kind: 'function',
        signature: 'verifyUser()',
        startLine: 1,
        endLine: 3,
        exported: true,
      },
      {
        fileId: callerFile.id,
        name: 'handleLogin',
        qualifiedName: 'handleLogin',
        kind: 'function',
        signature: 'handleLogin()',
        startLine: 1,
        endLine: 3,
        exported: true,
      },
      {
        fileId: calleeFile.id,
        name: 'hashPassword',
        qualifiedName: 'hashPassword',
        kind: 'function',
        signature: 'hashPassword()',
        startLine: 1,
        endLine: 3,
        exported: true,
      },
      {
        fileId: lowConfFile.id,
        name: 'maybeHelper',
        qualifiedName: 'maybeHelper',
        kind: 'function',
        signature: 'maybeHelper()',
        startLine: 1,
        endLine: 3,
        exported: true,
      },
    ]);
    if (!seedSym || !callerSym || !calleeSym || !lowSym) {
      throw new Error('Expected symbols');
    }

    const seedSource = 'export function verifyUser() {\n  return hashPassword();\n}';
    const callerSource = 'export function handleLogin() {\n  return verifyUser();\n}';
    const calleeSource = 'export function hashPassword() {\n  return "hashed";\n}';
    const testSource = 'import { verifyUser } from "../src/auth";\nverifyUser();';
    const lowSource = 'export function maybeHelper() {\n  return "low";\n}';

    const seedChunks = await chunkFile({
      filePath: 'src/auth.ts',
      source: seedSource,
      language: 'ts',
    });
    const callerChunks = await chunkFile({
      filePath: 'src/routes.ts',
      source: callerSource,
      language: 'ts',
    });
    const calleeChunks = await chunkFile({
      filePath: 'src/crypto.ts',
      source: calleeSource,
      language: 'ts',
    });
    const testChunks = await chunkFile({
      filePath: 'tests/auth.test.ts',
      source: testSource,
      language: 'ts',
    });
    const lowChunks = await chunkFile({
      filePath: 'src/guess.ts',
      source: lowSource,
      language: 'ts',
    });

    await persistChunks(dbClient.db, {
      repoId: repo.id,
      files: [
        {
          fileId: seedFile.id,
          chunks: seedChunks,
          symbolIdByQualifiedName: new Map([['verifyUser', seedSym.id]]),
        },
        {
          fileId: callerFile.id,
          chunks: callerChunks,
          symbolIdByQualifiedName: new Map([['handleLogin', callerSym.id]]),
        },
        {
          fileId: calleeFile.id,
          chunks: calleeChunks,
          symbolIdByQualifiedName: new Map([['hashPassword', calleeSym.id]]),
        },
        { fileId: testFile.id, chunks: testChunks },
        {
          fileId: lowConfFile.id,
          chunks: lowChunks,
          symbolIdByQualifiedName: new Map([['maybeHelper', lowSym.id]]),
        },
      ],
    });

    // Insert edges including a cycle (caller -> seed and seed -> caller) + low confidence edge (0.35)
    await insertEdges(dbClient.db, [
      {
        repoId: repo.id,
        kind: 'calls',
        srcType: 'symbol',
        srcId: callerSym.id,
        dstType: 'symbol',
        dstId: seedSym.id,
        confidence: 0.95,
        meta: {},
      },
      {
        repoId: repo.id,
        kind: 'calls',
        srcType: 'symbol',
        srcId: seedSym.id,
        dstType: 'symbol',
        dstId: calleeSym.id,
        confidence: 0.9,
        meta: {},
      },
      {
        repoId: repo.id,
        kind: 'calls',
        srcType: 'symbol',
        srcId: seedSym.id,
        dstType: 'symbol',
        dstId: callerSym.id,
        confidence: 0.85,
        meta: {},
      },
      {
        repoId: repo.id,
        kind: 'tests',
        srcType: 'file',
        srcId: testFile.id,
        dstType: 'symbol',
        dstId: seedSym.id,
        confidence: 0.9,
        meta: {},
      },
      {
        repoId: repo.id,
        kind: 'calls',
        srcType: 'symbol',
        srcId: seedSym.id,
        dstType: 'symbol',
        dstId: lowSym.id,
        confidence: 0.35,
        meta: {},
      },
    ]);

    const firstSeedChunk = seedChunks[0];
    if (!firstSeedChunk) {
      throw new Error('Expected seed chunk');
    }

    // Fetch actual DB chunkId for seed
    const seedHit: HybridSearchHit = {
      chunkId: await import('drizzle-orm').then(async ({ eq }) => {
        const { chunks } = await import('../db/schema.js');
        const [row] = await dbClient.db
          .select({ id: chunks.id })
          .from(chunks)
          .where(eq(chunks.fileId, seedFile.id));
        return row?.id ?? '';
      }),
      fileId: seedFile.id,
      filePath: 'src/auth.ts',
      symbolId: seedSym.id,
      startLine: firstSeedChunk.startLine,
      endLine: firstSeedChunk.endLine,
      text: firstSeedChunk.text,
      contentHash: firstSeedChunk.contentHash,
      rrfScore: 0.03,
      ftsRank: 1,
      vectorRank: 1,
      sources: ['fts', 'vector'],
    };

    const expanded = await expandHitsWithGraph(dbClient.db, {
      repoId: repo.id,
      seeds: [seedHit],
      minConfidence: 0.7,
      tokenBudget: 4000,
    });

    const expandedPaths = expanded.chunks.map((c) => c.filePath);
    expect(expandedPaths).toContain('src/auth.ts');
    expect(expandedPaths).toContain('src/routes.ts');
    expect(expandedPaths).toContain('src/crypto.ts');
    expect(expandedPaths).toContain('tests/auth.test.ts');
    expect(expandedPaths).not.toContain('src/guess.ts');
    // No duplicates despite cycle
    expect(new Set(expanded.chunks.map((c) => c.chunkId)).size).toBe(expanded.chunks.length);

    // Budget enforcement: tight budget prevents adding all neighbors
    const budgeted = await expandHitsWithGraph(dbClient.db, {
      repoId: repo.id,
      seeds: [seedHit],
      minConfidence: 0.7,
      tokenBudget: 50,
    });
    expect(budgeted.totalTokens).toBeLessThanOrEqual(50);
    expect(budgeted.truncatedByBudget).toBe(true);
  });
});
