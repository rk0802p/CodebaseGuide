import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { FakeLlm } from '../llm/fake.js';
import { ensureUniqueModuleName, summarizeModule } from './module-summarizer.js';

describe('summarizeModule', () => {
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

  it('enforces module name uniqueness within <= 3 words on collision', () => {
    const used = new Set<string>();
    expect(ensureUniqueModuleName('User Auth', used)).toBe('User Auth');
    expect(ensureUniqueModuleName('User Auth', used)).toBe('User Auth 2');
    expect(ensureUniqueModuleName('User Auth', used)).toBe('User Auth 3');
    expect(ensureUniqueModuleName('Core API Service Layer', used)).toBe('Core API Service');
    expect(ensureUniqueModuleName('Core API Service Layer', used)).toBe('Core API Service-2');
  });

  it('produces module summaries from scripted FakeLlm outputs with collision suffixing and caching', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/mod-sum',
      owner: 'example',
      name: 'mod-sum',
      status: 'ready',
    });

    const llm = new FakeLlm({
      scripted: [
        {
          kind: 'response',
          text: JSON.stringify({
            name: 'Authentication',
            summary: 'Handles password verification and login.',
            responsibilities: ['Verify passwords', 'Issue tokens'],
            mentions: ['src/auth/login.ts'],
          }),
        },
        {
          kind: 'response',
          text: JSON.stringify({
            name: 'Authentication',
            summary: 'Manages OAuth and session refresh.',
            responsibilities: ['Refresh tokens'],
            mentions: ['src/auth/oauth.ts'],
          }),
        },
      ],
    });

    const usedNames = new Set<string>();

    const mod1 = await summarizeModule(dbClient.db, {
      input: {
        repoId: repo.id,
        moduleId: '00000000-0000-4000-8000-000000000101',
        directoryHint: 'src/auth',
        memberFiles: [
          {
            fileId: 'f1',
            path: 'src/auth/login.ts',
            centrality: 0.8,
            summaryText: 'Logs in users.',
            summaryHash: 'h1',
          },
        ],
      },
      llm,
      usedNames,
    });
    expect(mod1.summary.name).toBe('Authentication');
    expect(mod1.cacheHit).toBe(false);

    const mod2 = await summarizeModule(dbClient.db, {
      input: {
        repoId: repo.id,
        moduleId: '00000000-0000-4000-8000-000000000102',
        directoryHint: 'src/oauth',
        memberFiles: [
          {
            fileId: 'f2',
            path: 'src/auth/oauth.ts',
            centrality: 0.6,
            summaryText: 'Handles OAuth callbacks.',
            summaryHash: 'h2',
          },
        ],
      },
      llm,
      usedNames,
    });
    expect(mod2.summary.name).toBe('Authentication 2');
    expect(llm.callCount).toBe(2);

    // Re-running mod1 hits cache
    const mod1Cached = await summarizeModule(dbClient.db, {
      input: {
        repoId: repo.id,
        moduleId: '00000000-0000-4000-8000-000000000101',
        directoryHint: 'src/auth',
        memberFiles: [
          {
            fileId: 'f1',
            path: 'src/auth/login.ts',
            centrality: 0.8,
            summaryText: 'Logs in users.',
            summaryHash: 'h1',
          },
        ],
      },
      llm,
      usedNames: new Set<string>(),
    });
    expect(mod1Cached.cacheHit).toBe(true);
    expect(llm.callCount).toBe(2);
  });
});
