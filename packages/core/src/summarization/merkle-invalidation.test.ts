import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../llm/types.js';
import { type SummarizeRepoInput, summarizeRepository } from './pipeline.js';

function createSchemaAwareFakeLlm(): LlmClient & { callCount: number } {
  const client = {
    callCount: 0,
    async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      client.callCount++;
      const prompt = request.messages[0]?.content ?? '';
      let text = '{}';

      if (prompt.includes('File: src/auth/login.ts')) {
        text = JSON.stringify({
          purpose: 'Handles user login.',
          keyExports: ['loginUser'],
          dependencies: [],
          mentions: ['src/auth/login.ts', 'loginUser'],
        });
      } else if (prompt.includes('File: src/auth/session.ts')) {
        text = JSON.stringify({
          purpose: 'Manages session tokens.',
          keyExports: ['createSession'],
          dependencies: [],
          mentions: ['src/auth/session.ts', 'createSession'],
        });
      } else if (prompt.includes('File: src/billing/tax.ts')) {
        text = JSON.stringify({
          purpose: 'Calculates sales tax.',
          keyExports: ['calculateTax'],
          dependencies: [],
          mentions: ['src/billing/tax.ts', 'calculateTax'],
        });
      } else if (prompt.includes('File: src/billing/invoice.ts')) {
        text = JSON.stringify({
          purpose: 'Creates invoices.',
          keyExports: ['createInvoice'],
          dependencies: [],
          mentions: ['src/billing/invoice.ts', 'createInvoice'],
        });
      } else if (prompt.includes('Directory Hint: src/auth')) {
        text = JSON.stringify({
          name: 'Auth Module',
          summary: 'Handles login and sessions.',
          responsibilities: ['Login', 'Sessions'],
          mentions: ['src/auth/login.ts'],
        });
      } else if (prompt.includes('Directory Hint: src/billing')) {
        text = JSON.stringify({
          name: 'Billing Module',
          summary: 'Handles tax and invoicing.',
          responsibilities: ['Tax', 'Invoices'],
          mentions: ['src/billing/tax.ts'],
        });
      } else {
        text = JSON.stringify({
          purpose: 'E-commerce backend.',
          architectureStyle: 'modular monolith',
          topModules: [
            { name: 'Auth Module', role: 'Auth' },
            { name: 'Billing Module', role: 'Billing' },
          ],
          techStack: ['TypeScript'],
          mentions: ['Auth Module', 'Billing Module'],
        });
      }

      return {
        text,
        usage: { inputTokens: 100, outputTokens: 50 },
        provider: 'fake-llm',
        model: 'fake-v1',
      };
    },
  };
  return client;
}

describe('Merkle-style summary invalidation', () => {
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

  it('only invalidates the changed file, its owning module, and the system overview while leaving sibling modules cached', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/merkle-repo',
      owner: 'example',
      name: 'merkle-repo',
      status: 'ready',
    });

    const llm = createSchemaAwareFakeLlm();

    const makeInput = (loginHash: string): SummarizeRepoInput => ({
      repoId: repo.id,
      repoName: 'merkle-repo',
      languages: ['typescript'],
      packageRoots: ['.'],
      entrypoints: ['src/auth/login.ts'],
      files: [
        {
          repoId: repo.id,
          fileId: '00000000-0000-4000-8000-000000000001',
          filePath: 'src/auth/login.ts',
          language: 'ts',
          sizeBytes: 300,
          lineCount: 15,
          contentHash: loginHash,
          centrality: 0.9,
          symbols: [
            {
              qualifiedName: 'loginUser',
              kind: 'function',
              signature: 'loginUser()',
              exported: true,
            },
          ],
          imports: [],
        },
        {
          repoId: repo.id,
          fileId: '00000000-0000-4000-8000-000000000002',
          filePath: 'src/auth/session.ts',
          language: 'ts',
          sizeBytes: 300,
          lineCount: 15,
          contentHash: 'session-hash-v1',
          centrality: 0.7,
          symbols: [
            {
              qualifiedName: 'createSession',
              kind: 'function',
              signature: 'createSession()',
              exported: true,
            },
          ],
          imports: [],
        },
        {
          repoId: repo.id,
          fileId: '00000000-0000-4000-8000-000000000003',
          filePath: 'src/billing/tax.ts',
          language: 'ts',
          sizeBytes: 300,
          lineCount: 15,
          contentHash: 'tax-hash-v1',
          centrality: 0.6,
          symbols: [
            {
              qualifiedName: 'calculateTax',
              kind: 'function',
              signature: 'calculateTax()',
              exported: true,
            },
          ],
          imports: [],
        },
        {
          repoId: repo.id,
          fileId: '00000000-0000-4000-8000-000000000004',
          filePath: 'src/billing/invoice.ts',
          language: 'ts',
          sizeBytes: 300,
          lineCount: 15,
          contentHash: 'invoice-hash-v1',
          centrality: 0.5,
          symbols: [
            {
              qualifiedName: 'createInvoice',
              kind: 'function',
              signature: 'createInvoice()',
              exported: true,
            },
          ],
          imports: [],
        },
      ],
      modules: [
        {
          moduleId: '00000000-0000-4000-8000-000000000101',
          directoryHint: 'src/auth',
          memberFileIds: [
            '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000002',
          ],
        },
        {
          moduleId: '00000000-0000-4000-8000-000000000102',
          directoryHint: 'src/billing',
          memberFileIds: [
            '00000000-0000-4000-8000-000000000003',
            '00000000-0000-4000-8000-000000000004',
          ],
        },
      ],
    });

    // Run 1: all 7 summaries generated (4 files + 2 modules + 1 system)
    const run1 = await summarizeRepository(dbClient.db, {
      input: makeInput('login-hash-v1'),
      llm,
    });
    expect(run1.llmCallsMade).toBe(7);
    expect(run1.cacheHits).toBe(0);
    expect(llm.callCount).toBe(7);

    // Run 2: no changes -> 0 LLM calls, 7 cache hits
    const run2 = await summarizeRepository(dbClient.db, {
      input: makeInput('login-hash-v1'),
      llm,
    });
    expect(run2.llmCallsMade).toBe(0);
    expect(run2.cacheHits).toBe(7);
    expect(llm.callCount).toBe(7);

    // Run 3: change only src/auth/login.ts -> only login.ts, Auth Module, and system re-run (3 calls)
    const run3 = await summarizeRepository(dbClient.db, {
      input: makeInput('login-hash-v2'),
      llm,
    });
    expect(run3.llmCallsMade).toBe(3);
    expect(run3.cacheHits).toBe(4);
    expect(llm.callCount).toBe(10);
    expect(run3.moduleResults.get('00000000-0000-4000-8000-000000000102')?.cacheHit).toBe(true);
    expect(run3.moduleResults.get('00000000-0000-4000-8000-000000000101')?.cacheHit).toBe(false);
  });
});
