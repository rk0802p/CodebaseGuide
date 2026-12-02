import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../llm/types.js';
import { JobBudgetGuard } from './budget.js';
import { summarizeRepository } from './pipeline.js';

describe('JobBudgetGuard and graceful degradation', () => {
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

  it('enforces call and token limits, sets partial=true, and summarizes highest-centrality files first', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/budget-repo',
      owner: 'example',
      name: 'budget-repo',
      status: 'ready',
    });

    const calledForFiles: string[] = [];
    const llm: LlmClient = {
      async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
        const prompt = request.messages[0]?.content ?? '';
        const match = prompt.match(/File:\s+([^\r\n]+)/);
        if (match?.[1]) {
          calledForFiles.push(match[1].trim());
        }
        return {
          text: JSON.stringify({
            purpose: 'Summarized by LLM.',
            keyExports: ['fn'],
            dependencies: [],
            mentions: [match?.[1]?.trim() ?? 'file.ts'],
          }),
          usage: { inputTokens: 120, outputTokens: 40 },
          provider: 'fake-llm',
          model: 'fake-v1',
        };
      },
    };

    const guard = new JobBudgetGuard({ maxCalls: 2, maxTokens: 5000 });

    // Pass files in ascending centrality order to verify pipeline sorts by descending centrality
    const result = await summarizeRepository(dbClient.db, {
      input: {
        repoId: repo.id,
        repoName: 'budget-repo',
        languages: ['typescript'],
        packageRoots: ['.'],
        entrypoints: ['src/core.ts'],
        files: [
          {
            repoId: repo.id,
            fileId: '00000000-0000-4000-8000-000000000001',
            filePath: 'src/low.ts',
            language: 'ts',
            sizeBytes: 200,
            lineCount: 10,
            contentHash: 'h-low',
            centrality: 0.1,
            symbols: [
              { qualifiedName: 'lowFn', kind: 'function', signature: 'lowFn()', exported: true },
            ],
            imports: [],
          },
          {
            repoId: repo.id,
            fileId: '00000000-0000-4000-8000-000000000002',
            filePath: 'src/mid.ts',
            language: 'ts',
            sizeBytes: 200,
            lineCount: 10,
            contentHash: 'h-mid',
            centrality: 0.5,
            symbols: [
              { qualifiedName: 'midFn', kind: 'function', signature: 'midFn()', exported: true },
            ],
            imports: [],
          },
          {
            repoId: repo.id,
            fileId: '00000000-0000-4000-8000-000000000003',
            filePath: 'src/core.ts',
            language: 'ts',
            sizeBytes: 200,
            lineCount: 10,
            contentHash: 'h-core',
            centrality: 0.95,
            symbols: [
              { qualifiedName: 'coreFn', kind: 'function', signature: 'coreFn()', exported: true },
            ],
            imports: [],
          },
        ],
        modules: [
          {
            moduleId: '00000000-0000-4000-8000-000000000101',
            directoryHint: 'src',
            memberFileIds: [
              '00000000-0000-4000-8000-000000000001',
              '00000000-0000-4000-8000-000000000002',
              '00000000-0000-4000-8000-000000000003',
            ],
          },
        ],
      },
      llm,
      budgetGuard: guard,
    });

    expect(result.partial).toBe(true);
    expect(result.llmCallsMade).toBe(2);
    expect(calledForFiles).toEqual(['src/core.ts', 'src/mid.ts']);
    expect(result.fileResults.get('00000000-0000-4000-8000-000000000003')?.degraded).toBe(false);
    expect(result.fileResults.get('00000000-0000-4000-8000-000000000002')?.degraded).toBe(false);
    expect(result.fileResults.get('00000000-0000-4000-8000-000000000001')?.degraded).toBe(true);
    expect(guard.snapshot().exhausted).toBe(true);

    // Token-cap test
    const tokenGuard = new JobBudgetGuard({ maxCalls: 100, maxTokens: 500 });
    expect(tokenGuard.canSpend(400)).toBe(true);
    tokenGuard.recordUsage(400);
    expect(tokenGuard.canSpend(200)).toBe(false);
  });
});
