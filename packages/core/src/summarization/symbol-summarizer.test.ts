import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { FakeLlm } from '../llm/fake.js';
import { type SummaryBudgetGuard, summarizeSymbol } from './symbol-summarizer.js';

describe('summarizeSymbol', () => {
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

  it('caches by input_hash + prompt_version, invalidates on code change, and consults budget guard', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/sym-sum',
      owner: 'example',
      name: 'sym-sum',
      status: 'ready',
    });

    const llm = new FakeLlm({
      scripted: [
        {
          kind: 'response',
          text: JSON.stringify({
            summary: 'Adds two numbers and returns the sum.',
            inputs: ['a', 'b'],
            sideEffects: [],
            mentions: ['add', 'src/math.ts'],
          }),
        },
        {
          kind: 'response',
          text: JSON.stringify({
            summary: 'Adds two numbers with logging and returns the sum.',
            inputs: ['a', 'b'],
            sideEffects: ['logs sum'],
            mentions: ['add', 'src/math.ts'],
          }),
        },
      ],
    });

    let canSpendCalls = 0;
    let recordedTokens = 0;
    let allowSpend = true;
    const budgetGuard: SummaryBudgetGuard = {
      canSpend() {
        canSpendCalls++;
        return allowSpend;
      },
      recordUsage(tokensUsed) {
        recordedTokens += tokensUsed;
      },
    };

    const baseInput = {
      repoId: repo.id,
      symbolId: '00000000-0000-4000-8000-000000000001',
      filePath: 'src/math.ts',
      qualifiedName: 'add',
      kind: 'function',
      signature: 'export function add(a: number, b: number): number',
      source: 'export function add(a: number, b: number): number { return a + b; }',
      neighbors: ['helper'],
    };

    // First call -> LLM called, budget consulted and recorded
    const first = await summarizeSymbol(dbClient.db, {
      input: baseInput,
      llm,
      budgetGuard,
    });
    expect(first.cacheHit).toBe(false);
    expect(first.degraded).toBe(false);
    expect(first.summary.summary).toContain('Adds two numbers');
    expect(llm.callCount).toBe(1);
    expect(canSpendCalls).toBe(1);
    expect(recordedTokens).toBeGreaterThan(0);

    // Second identical call -> cache hit, no LLM call, no budget spend
    const second = await summarizeSymbol(dbClient.db, {
      input: baseInput,
      llm,
      budgetGuard,
    });
    expect(second.cacheHit).toBe(true);
    expect(second.summary).toEqual(first.summary);
    expect(llm.callCount).toBe(1);
    expect(canSpendCalls).toBe(1);

    // Changed code -> new summary from LLM
    const changed = await summarizeSymbol(dbClient.db, {
      input: {
        ...baseInput,
        source:
          'export function add(a: number, b: number): number { console.log(a+b); return a + b; }',
      },
      llm,
      budgetGuard,
    });
    expect(changed.cacheHit).toBe(false);
    expect(changed.summary.sideEffects).toEqual(['logs sum']);
    expect(llm.callCount).toBe(2);
    expect(canSpendCalls).toBe(2);

    // Budget exhausted on a new symbol -> degrades gracefully without calling LLM
    allowSpend = false;
    const degraded = await summarizeSymbol(dbClient.db, {
      input: {
        ...baseInput,
        symbolId: '00000000-0000-4000-8000-000000000002',
        qualifiedName: 'mul',
      },
      llm,
      budgetGuard,
    });
    expect(degraded.degraded).toBe(true);
    expect(degraded.cacheHit).toBe(false);
    expect(degraded.summary.mentions).toContain('mul');
    expect(llm.callCount).toBe(2);
    expect(canSpendCalls).toBe(3);
  });
});
