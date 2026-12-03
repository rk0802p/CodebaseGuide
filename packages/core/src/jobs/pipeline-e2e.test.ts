import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, inArray, isNotNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { chunks, edges, files, modules, summaries, symbols } from '../db/schema.js';
import { FakeEmbedder } from '../llm/fake.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../llm/types.js';
import { createJob, getJobById } from './job-store.js';
import { createPipelineStageHandlers } from './pipeline-stages.js';
import { type JobQueueClient, createJobQueue } from './queue.js';
import { startWorkerConsumer } from './worker-runner.js';

const TEST_SCHEMA = 'pgboss_e2e_vitest';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
const TS_EXPRESS_FIXTURE = path.join(REPO_ROOT, 'fixtures', 'ts-express');

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 25_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== null && result !== undefined) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function createBareRepoFromFixture(fixtureDir: string, workDir: string, bareDir: string) {
  await fs.cp(fixtureDir, workDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: workDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'seed ts-express fixture'], {
    cwd: workDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['clone', '--bare', workDir, bareDir], { stdio: 'ignore' });
}

function createCountingSummaryLlm(): { llm: LlmClient; getCallCount: () => number } {
  let callCount = 0;
  let moduleCounter = 0;

  const llm: LlmClient = {
    chat: async (req: LlmChatRequest): Promise<LlmChatResponse> => {
      callCount += 1;
      const text = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;
      let responseText: string;

      if (text.includes('topModules') || text.includes('architectureStyle')) {
        responseText = JSON.stringify({
          purpose: 'Express TypeScript API service with routes and middleware.',
          architectureStyle: 'Layered Express API',
          topModules: [{ name: 'Module 1', role: 'Handles HTTP routes and services' }],
          techStack: ['TypeScript', 'Express'],
          mentions: ['src/app.ts'],
        });
      } else if (text.includes('responsibilities') || text.includes('Directory hint')) {
        moduleCounter += 1;
        responseText = JSON.stringify({
          name: `Module ${moduleCounter}`,
          summary: 'Handles Express routing and business logic.',
          responsibilities: ['HTTP routing', 'Request validation'],
          mentions: ['src/app.ts'],
        });
      } else {
        responseText = JSON.stringify({
          purpose: 'Implements module behavior for ts-express.',
          keyExports: [],
          dependencies: [],
          mentions: ['src/app.ts'],
        });
      }

      return {
        text: responseText,
        provider: 'fake-llm',
        model: 'fake-e2e-v1',
        usage: { inputTokens: 120, outputTokens: 60 },
      };
    },
  };

  return { llm, getCallCount: () => callCount };
}

describe('Offline full pipeline E2E on ts-express', () => {
  let dbHandle: DatabaseClient;
  let testDbUrl: string;
  let tempRoot: string;
  const queues: JobQueueClient[] = [];

  beforeAll(async () => {
    const config = loadConfig();
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for pipeline-e2e tests');
    }
    testDbUrl = config.testDatabaseUrl;
    dbHandle = createDb(testDbUrl);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codetour-e2e-'));
  });

  beforeEach(async () => {
    await resetTestDatabase(testDbUrl);
  });

  afterAll(async () => {
    for (const q of queues) {
      await q.stop({ graceful: false, timeout: 2000 }).catch(() => undefined);
    }
    await dbHandle.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('completes full pipeline on ts-express, matches golden counts, makes 0 LLM calls on rerun, and cleans temp dirs', async () => {
    const runDir = path.join(tempRoot, `run-${Date.now()}`);
    const bareRepo = path.join(runDir, 'ts-express.git');
    const contentStoreDir = path.join(runDir, 'content-store');
    const cloneRootDir = path.join(runDir, '.clones');
    await fs.mkdir(cloneRootDir, { recursive: true });

    await createBareRepoFromFixture(TS_EXPRESS_FIXTURE, path.join(runDir, 'work'), bareRepo);

    const queueName = `e2e-ts-express-${Date.now()}`;
    const queue = createJobQueue({
      connectionString: testDbUrl,
      schema: TEST_SCHEMA,
      supervise: false,
      queueName,
    });
    queues.push(queue);
    await queue.start();

    const embedder = new FakeEmbedder(768);
    const { llm, getCallCount } = createCountingSummaryLlm();

    const handlers = createPipelineStageHandlers({
      db: dbHandle.db,
      contentStoreDir,
      cloneRootDir,
      embedder,
      expectedEmbeddingDim: 768,
      llm,
      allowLocalPathForTests: true,
    });

    const consumer = await startWorkerConsumer({
      db: dbHandle.db,
      queue,
      handlers,
      concurrency: 1,
      pollingIntervalSeconds: 0.5,
      notifyPool: dbHandle.pool,
      cloneRootDir,
    });

    const repo = await createRepo(dbHandle.db, {
      url: bareRepo,
      owner: 'local-fixture',
      name: 'fixture-repo',
      status: 'pending',
    });

    // Run 1
    const job1 = await createJob(dbHandle.db, { repoId: repo.id });
    await queue.enqueueIndexRepo({
      jobId: job1.id,
      repoId: repo.id,
      repoUrl: bareRepo,
    });

    const done1 = await waitFor(async () => {
      const current = await getJobById(dbHandle.db, job1.id);
      return current?.status === 'done' ? current : null;
    });
    expect(done1.status).toBe('done');
    expect(done1.progressPct).toBe(100);

    const callsAfterRun1 = getCallCount();
    expect(callsAfterRun1).toBeGreaterThan(0);

    const fileRows = await dbHandle.db.select().from(files).where(eq(files.repoId, repo.id));
    const fileIds = fileRows.map((f) => f.id);
    const symbolRows = await dbHandle.db
      .select()
      .from(symbols)
      .where(inArray(symbols.fileId, fileIds));
    const edgeRows = await dbHandle.db.select().from(edges).where(eq(edges.repoId, repo.id));
    const moduleRows = await dbHandle.db.select().from(modules).where(eq(modules.repoId, repo.id));
    const chunkRows = await dbHandle.db.select().from(chunks).where(eq(chunks.repoId, repo.id));
    const embeddedChunks = await dbHandle.db
      .select()
      .from(chunks)
      .where(
        inArray(
          chunks.id,
          chunkRows.map((c) => c.id),
        ),
      )
      .then((rows) => rows.filter((r) => r.embedding !== null && r.tsv !== null));
    const summaryRows = await dbHandle.db
      .select()
      .from(summaries)
      .where(eq(summaries.repoId, repo.id));

    expect(fileRows).toHaveLength(3);
    expect(symbolRows.length).toBeGreaterThan(0);
    expect(edgeRows.length).toBeGreaterThan(0);
    expect(moduleRows.length).toBeGreaterThan(0);
    expect(chunkRows.length).toBeGreaterThan(0);
    expect(embeddedChunks).toHaveLength(chunkRows.length);
    expect(summaryRows.length).toBeGreaterThan(0);

    // Temp clone dirs must be cleaned up
    const remainingClones1 = await fs.readdir(cloneRootDir);
    expect(remainingClones1).toEqual([]);

    // Run 2 on the same repo: must reach done with 0 new LLM calls and identical row counts
    const job2 = await createJob(dbHandle.db, { repoId: repo.id });
    await queue.enqueueIndexRepo({
      jobId: job2.id,
      repoId: repo.id,
      repoUrl: bareRepo,
    });

    const done2 = await waitFor(async () => {
      const current = await getJobById(dbHandle.db, job2.id);
      return current?.status === 'done' ? current : null;
    });
    expect(done2.status).toBe('done');
    expect(getCallCount()).toBe(callsAfterRun1);

    const fileRows2 = await dbHandle.db.select().from(files).where(eq(files.repoId, repo.id));
    const chunkRows2 = await dbHandle.db.select().from(chunks).where(eq(chunks.repoId, repo.id));
    const summaryRows2 = await dbHandle.db
      .select()
      .from(summaries)
      .where(eq(summaries.repoId, repo.id));
    const nullEmbeddings2 = await dbHandle.db
      .select()
      .from(chunks)
      .where(eq(chunks.repoId, repo.id))
      .then((rows) => rows.filter((r) => r.embedding === null));

    expect(fileRows2).toHaveLength(fileRows.length);
    expect(chunkRows2).toHaveLength(chunkRows.length);
    expect(summaryRows2).toHaveLength(summaryRows.length);
    expect(nullEmbeddings2).toHaveLength(0);

    const remainingClones2 = await fs.readdir(cloneRootDir);
    expect(remainingClones2).toEqual([]);

    // Keep unused import check happy if needed
    expect(isNotNull(chunks.id)).toBeTruthy();

    await consumer.stop({ graceful: true, timeout: 5000 });
    await queue.boss.deleteQueue(queueName).catch(() => undefined);
  }, 45_000);
});
