import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { llmCache } from '../db/schema.js';
import { CachedLlmClient } from './cache.js';
import { FakeLlm } from './fake.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return cfg.testDatabaseUrl;
}

const baseReq = {
  system: 'You summarize files.',
  messages: [{ role: 'user' as const, content: 'export const x = 1;' }],
  maxTokens: 100,
  temperature: 0,
};

describe('CachedLlmClient', () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    const testUrl = getTestUrl();
    await resetTestDatabase(testUrl);
    client = createDb(testUrl);
  });

  beforeEach(async () => {
    await client.db.delete(llmCache);
  });

  afterAll(async () => {
    await client.close();
  });

  it('hits cache on second identical call and misses on promptVersion or input change', async () => {
    const fake = new FakeLlm({ provider: 'nvidia', model: 'llama-70b' });
    const cachedV1 = new CachedLlmClient({
      inner: fake,
      db: client.db,
      promptVersion: 'v1',
      modelClass: 'bulk',
    });

    const first = await cachedV1.chat(baseReq);
    const second = await cachedV1.chat(baseReq);
    expect(second).toEqual(first);
    expect(fake.callCount).toBe(1);

    // Changed input misses
    await cachedV1.chat({
      ...baseReq,
      messages: [{ role: 'user', content: 'export const y = 2;' }],
    });
    expect(fake.callCount).toBe(2);

    // Changed promptVersion misses
    const cachedV2 = new CachedLlmClient({
      inner: fake,
      db: client.db,
      promptVersion: 'v2',
      modelClass: 'bulk',
    });
    await cachedV2.chat(baseReq);
    expect(fake.callCount).toBe(3);
  });

  it('coalesces concurrent identical calls into a single provider call', async () => {
    let calls = 0;
    const slowFake = {
      chat: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          text: 'coalesced',
          usage: { inputTokens: 10, outputTokens: 3 },
          provider: 'groq',
          model: 'llama-8b',
        };
      },
    };

    const cached = new CachedLlmClient({
      inner: slowFake,
      db: client.db,
      promptVersion: 'v1',
      modelClass: 'bulk',
    });

    const results = await Promise.all([
      cached.chat(baseReq),
      cached.chat(baseReq),
      cached.chat(baseReq),
    ]);

    expect(calls).toBe(1);
    expect(results.map((r) => r.text)).toEqual(['coalesced', 'coalesced', 'coalesced']);
  });
});
