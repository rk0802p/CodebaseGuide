import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { FakeLlm } from '../llm/fake.js';
import { summarizeSystem } from './system-summarizer.js';

describe('summarizeSystem', () => {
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

  it('cross-checks topModules against existing modules, strips hallucinated names, and caches', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/sys-sum',
      owner: 'example',
      name: 'sys-sum',
      status: 'ready',
    });

    const llm = new FakeLlm({
      scripted: [
        {
          kind: 'response',
          text: JSON.stringify({
            purpose: 'E-commerce API backend.',
            architectureStyle: 'modular monolith',
            topModules: [
              { name: 'authentication', role: 'User login and sessions' },
              { name: 'Phantom Cache', role: 'Hallucinated module' },
              { name: 'Billing', role: 'Tax and invoice creation' },
            ],
            techStack: ['TypeScript', 'PostgreSQL'],
            mentions: ['Authentication', 'Billing', 'src/app.ts'],
          }),
        },
      ],
    });

    const input = {
      repoId: repo.id,
      repoName: 'shop-api',
      languages: ['typescript'],
      packageRoots: ['.'],
      entrypoints: ['src/app.ts'],
      modules: [
        {
          moduleId: 'm1',
          name: 'Authentication',
          summaryText: 'Handles login and sessions.',
          summaryHash: 'h1',
        },
        {
          moduleId: 'm2',
          name: 'Billing',
          summaryText: 'Calculates tax and invoices.',
          summaryHash: 'h2',
        },
      ],
    };

    const first = await summarizeSystem(dbClient.db, { input, llm });
    expect(first.cacheHit).toBe(false);
    expect(first.strippedModuleNames).toEqual(['Phantom Cache']);
    expect(first.overview.topModules.map((m) => m.name)).toEqual(['Authentication', 'Billing']);
    expect(llm.callCount).toBe(1);

    const second = await summarizeSystem(dbClient.db, { input, llm });
    expect(second.cacheHit).toBe(true);
    expect(second.overview).toEqual(first.overview);
    expect(llm.callCount).toBe(1);
  });
});
