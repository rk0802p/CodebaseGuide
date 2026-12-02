import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { FakeLlm } from '../llm/fake.js';
import {
  computeFileSummaryInputHash,
  evaluateFileSkipRule,
  summarizeFile,
} from './file-summarizer.js';

describe('summarizeFile', () => {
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

  it('skips barrel and tiny config files with template summaries without calling LLM', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/file-sum-skip',
      owner: 'example',
      name: 'file-sum-skip',
      status: 'ready',
    });
    const llm = new FakeLlm();

    const barrelInput = {
      repoId: repo.id,
      fileId: '00000000-0000-4000-8000-000000000010',
      filePath: 'src/index.ts',
      language: 'ts',
      sizeBytes: 80,
      lineCount: 2,
      contentHash: 'a'.repeat(64),
      symbols: [],
      imports: ['./auth.js', './billing.js'],
    };
    expect(evaluateFileSkipRule(barrelInput)).toEqual({ skip: true, reason: 'barrel_file' });

    const barrelRes = await summarizeFile(dbClient.db, { input: barrelInput, llm });
    expect(barrelRes.skipped).toBe(true);
    expect(barrelRes.skipReason).toBe('barrel_file');
    expect(barrelRes.summary.purpose).toContain('Barrel module');
    expect(llm.callCount).toBe(0);

    const configInput = {
      repoId: repo.id,
      fileId: '00000000-0000-4000-8000-000000000011',
      filePath: 'config.json',
      language: 'json',
      sizeBytes: 120,
      lineCount: 6,
      contentHash: 'b'.repeat(64),
      symbols: [],
      imports: [],
    };
    expect(evaluateFileSkipRule(configInput)).toEqual({ skip: true, reason: 'tiny_config' });

    const configRes = await summarizeFile(dbClient.db, { input: configInput, llm });
    expect(configRes.skipped).toBe(true);
    expect(configRes.skipReason).toBe('tiny_config');
    expect(llm.callCount).toBe(0);
  });

  it('caches file summaries and invalidates when dependency contentHash changes', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/file-sum-cache',
      owner: 'example',
      name: 'file-sum-cache',
      status: 'ready',
    });

    const llm = new FakeLlm({
      scripted: [
        {
          kind: 'response',
          text: JSON.stringify({
            purpose: 'Authenticates users via password verification.',
            keyExports: ['loginUser'],
            dependencies: ['./password.js'],
            mentions: ['src/auth/login.ts', 'loginUser'],
          }),
        },
        {
          kind: 'response',
          text: JSON.stringify({
            purpose: 'Authenticates users with updated password policy.',
            keyExports: ['loginUser'],
            dependencies: ['./password.js'],
            mentions: ['src/auth/login.ts', 'loginUser'],
          }),
        },
      ],
    });

    const baseInput = {
      repoId: repo.id,
      fileId: '00000000-0000-4000-8000-000000000020',
      filePath: 'src/auth/login.ts',
      language: 'ts',
      sizeBytes: 600,
      lineCount: 25,
      contentHash: 'c'.repeat(64),
      symbols: [
        {
          qualifiedName: 'loginUser',
          kind: 'function',
          signature: 'export function loginUser(u: string, p: string): boolean',
          exported: true,
        },
      ],
      imports: ['./password.js'],
      dependencies: [{ path: 'src/auth/password.ts', contentHash: 'd'.repeat(64) }],
    };

    const first = await summarizeFile(dbClient.db, { input: baseInput, llm });
    expect(first.cacheHit).toBe(false);
    expect(first.skipped).toBe(false);
    expect(llm.callCount).toBe(1);

    const second = await summarizeFile(dbClient.db, { input: baseInput, llm });
    expect(second.cacheHit).toBe(true);
    expect(second.summary).toEqual(first.summary);
    expect(llm.callCount).toBe(1);

    // Dependency hash changes -> inputHash changes -> re-summarized
    const depChangedInput = {
      ...baseInput,
      dependencies: [{ path: 'src/auth/password.ts', contentHash: 'e'.repeat(64) }],
    };
    expect(computeFileSummaryInputHash(depChangedInput)).not.toBe(
      computeFileSummaryInputHash(baseInput),
    );

    const third = await summarizeFile(dbClient.db, { input: depChangedInput, llm });
    expect(third.cacheHit).toBe(false);
    expect(third.summary.purpose).toContain('updated password policy');
    expect(llm.callCount).toBe(2);
  });
});
