import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from './client.js';
import {
  files,
  flows,
  gitStats,
  jobs,
  llmCache,
  progress,
  repos,
  summaries,
  tours,
} from './schema.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return cfg.testDatabaseUrl;
}

describe('pipeline, tour, job, and cache tables', () => {
  let client: DatabaseClient;

  beforeAll(async () => {
    const testUrl = getTestUrl();
    await resetTestDatabase(testUrl);
    client = createDb(testUrl);
  });

  beforeEach(async () => {
    await client.db.delete(repos);
    await client.db.delete(llmCache);
  });

  afterAll(async () => {
    await client.close();
  });

  it('inserts and selects summaries, tours, flows, git_stats, jobs, llm_cache, and progress', async () => {
    const [repo] = await client.db
      .insert(repos)
      .values({ url: 'https://github.com/octocat/all', owner: 'octocat', name: 'all' })
      .returning();
    if (!repo) throw new Error('Expected repo');

    const [file] = await client.db
      .insert(files)
      .values({
        repoId: repo.id,
        path: 'src/index.ts',
        language: 'typescript',
        sizeBytes: 10,
        lineCount: 1,
        contentHash: 'h1',
      })
      .returning();
    if (!file) throw new Error('Expected file');

    const [summary] = await client.db
      .insert(summaries)
      .values({
        repoId: repo.id,
        targetType: 'file',
        targetId: file.id,
        promptVersion: 'v1',
        inputHash: 'in-1',
        modelClass: 'bulk',
        provider: 'ollama',
        model: 'llama3.2',
        content: { text: 'Entry point' },
      })
      .returning();
    expect(summary?.targetType).toBe('file');

    const [tour] = await client.db
      .insert(tours)
      .values({
        repoId: repo.id,
        audience: 'beginner',
        goal: '',
        sha: 'abc1234',
        data: { stops: [] },
        verified: true,
      })
      .returning();
    if (!tour) throw new Error('Expected tour');

    const [flow] = await client.db
      .insert(flows)
      .values({
        repoId: repo.id,
        label: 'POST /login',
        sha: 'abc1234',
        data: { steps: [] },
        verified: true,
      })
      .returning();
    expect(flow?.label).toBe('POST /login');

    const [stats] = await client.db
      .insert(gitStats)
      .values({
        repoId: repo.id,
        fileId: file.id,
        churnCommits: 5,
        distinctAuthors: 2,
        coChange: { 'src/auth.ts': 3 },
      })
      .returning();
    expect(stats?.churnCommits).toBe(5);

    const [job] = await client.db
      .insert(jobs)
      .values({
        repoId: repo.id,
        status: 'queued',
        stage: 'queued',
        progressPct: 0,
      })
      .returning();
    expect(job?.status).toBe('queued');

    const [prog] = await client.db
      .insert(progress)
      .values({
        repoId: repo.id,
        tourId: tour.id,
        completedStopIds: ['stop-1'],
        currentStopIndex: 1,
      })
      .returning();
    expect(prog?.currentStopIndex).toBe(1);

    await client.db.insert(llmCache).values({
      cacheKey: 'sha256-key-1',
      promptVersion: 'v1',
      modelClass: 'bulk',
      provider: 'ollama',
      model: 'llama3.2',
      responseText: '{"ok":true}',
      inputTokens: 10,
      outputTokens: 5,
    });
    const cached = await client.db
      .select()
      .from(llmCache)
      .where(eq(llmCache.cacheKey, 'sha256-key-1'));
    expect(cached).toHaveLength(1);
  });

  it('enforces unique constraints on llm_cache and summaries', async () => {
    await client.db.insert(llmCache).values({
      cacheKey: 'dup-key',
      promptVersion: 'v1',
      modelClass: 'bulk',
      provider: 'ollama',
      model: 'llama3.2',
      responseText: 'first',
    });

    await expect(
      client.db.insert(llmCache).values({
        cacheKey: 'dup-key',
        promptVersion: 'v1',
        modelClass: 'bulk',
        provider: 'ollama',
        model: 'llama3.2',
        responseText: 'second',
      }),
    ).rejects.toThrow();

    const [repo] = await client.db
      .insert(repos)
      .values({ url: 'https://github.com/octocat/s', owner: 'octocat', name: 's' })
      .returning();
    if (!repo) throw new Error('Expected repo');

    await client.db.insert(summaries).values({
      repoId: repo.id,
      targetType: 'system',
      targetId: repo.id,
      promptVersion: 'v1',
      inputHash: 'h1',
      modelClass: 'long',
      provider: 'gemini',
      model: 'gemini-flash',
      content: { summary: 'A' },
    });

    await expect(
      client.db.insert(summaries).values({
        repoId: repo.id,
        targetType: 'system',
        targetId: repo.id,
        promptVersion: 'v1',
        inputHash: 'h2',
        modelClass: 'long',
        provider: 'gemini',
        model: 'gemini-flash',
        content: { summary: 'B' },
      }),
    ).rejects.toThrow();
  });
});
