import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { createJob, getJobById } from './job-store.js';
import { type JobQueueClient, createJobQueue } from './queue.js';
import {
  ACTIVE_EXECUTION_STAGES,
  type ActiveExecutionStage,
  STAGE_FAILURE_CODES,
  StageExecutionError,
  cancelJob,
  createStubStageHandlers,
  runJobPipeline,
  startWorkerConsumer,
} from './worker-runner.js';

const TEST_SCHEMA = 'pgboss_failure_vitest';

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 15_000,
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

describe('Stage failures, bounded retries, partial results, and cancellation', () => {
  let dbHandle: DatabaseClient;
  let testDbUrl: string;
  let tempRoot: string;
  const queues: JobQueueClient[] = [];

  beforeAll(async () => {
    const config = loadConfig();
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for failure-cancel tests');
    }
    testDbUrl = config.testDatabaseUrl;
    dbHandle = createDb(testDbUrl);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codetour-fail-cancel-'));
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

  it('yields typed failure state, errorCode, and partial flag for every pipeline stage', async () => {
    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/fail-stages',
      owner: 'example',
      name: 'fail-stages',
      status: 'pending',
    });

    for (let idx = 0; idx < ACTIVE_EXECUTION_STAGES.length; idx++) {
      const failingStage = ACTIVE_EXECUTION_STAGES[idx];
      if (!failingStage) {
        continue;
      }
      const job = await createJob(dbHandle.db, { repoId: repo.id });
      const handlers = createStubStageHandlers({
        onStage: (stage) => {
          if (stage === failingStage) {
            throw new StageExecutionError(
              stage,
              STAGE_FAILURE_CODES[stage],
              `Injected failure at ${stage}`,
              { retryable: false },
            );
          }
        },
      });

      await expect(
        runJobPipeline(
          dbHandle.db,
          job.id,
          { jobId: job.id, repoId: repo.id, repoUrl: repo.url },
          handlers,
        ),
      ).rejects.toThrow(`Injected failure at ${failingStage}`);

      const failed = await getJobById(dbHandle.db, job.id);
      expect(failed?.status).toBe('failed');
      expect(failed?.stage).toBe(failingStage);
      expect(failed?.errorCode).toBe(STAGE_FAILURE_CODES[failingStage]);
      // Stages after cloning preserve partial=true from earlier completed stages
      expect(failed?.partial).toBe(idx > 0);
    }
  });

  it('retries a transient stage failure via pg-boss and completes on retry', async () => {
    const queueName = `retry-stage-${Date.now()}`;
    const queue = createJobQueue({
      connectionString: testDbUrl,
      schema: TEST_SCHEMA,
      supervise: false,
      queueName,
      retryLimit: 2,
      retryDelay: 1,
    });
    queues.push(queue);
    await queue.start();

    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/retry-stage',
      owner: 'example',
      name: 'retry-stage',
      status: 'pending',
    });
    const job = await createJob(dbHandle.db, { repoId: repo.id });

    let parseAttempts = 0;
    const consumer = await startWorkerConsumer({
      db: dbHandle.db,
      queue,
      concurrency: 1,
      pollingIntervalSeconds: 0.5,
      handlers: createStubStageHandlers({
        onStage: (stage) => {
          if (stage === 'parsing') {
            parseAttempts += 1;
            if (parseAttempts === 1) {
              throw new StageExecutionError('parsing', 'PARSE_TIMEOUT', 'Transient parse timeout', {
                retryable: true,
              });
            }
          }
        },
      }),
    });

    await queue.enqueueIndexRepo({
      jobId: job.id,
      repoId: repo.id,
      repoUrl: repo.url,
    });

    const done = await waitFor(async () => {
      const current = await getJobById(dbHandle.db, job.id);
      return current?.status === 'done' ? current : null;
    });

    expect(done.status).toBe('done');
    expect(parseAttempts).toBe(2);

    await consumer.stop({ graceful: true, timeout: 5000 });
    await queue.boss.deleteQueue(queueName).catch(() => undefined);
  }, 20_000);

  it('cancels a running job promptly between stages and cleans .clones/', async () => {
    const cloneRootDir = path.join(tempRoot, '.clones-cancel');
    const cloneDir = path.join(cloneRootDir, 'temp-repo-clone');
    await fs.mkdir(cloneDir, { recursive: true });
    await fs.writeFile(path.join(cloneDir, 'dummy.txt'), 'cloned');

    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/cancel-mid',
      owner: 'example',
      name: 'cancel-mid',
      status: 'pending',
    });
    const job = await createJob(dbHandle.db, { repoId: repo.id });

    const ranStages: ActiveExecutionStage[] = [];
    let cloningEnteredResolve: (() => void) | undefined;
    const cloningEntered = new Promise<void>((resolve) => {
      cloningEnteredResolve = resolve;
    });
    let releaseCloningResolve: (() => void) | undefined;
    const releaseCloning = new Promise<void>((resolve) => {
      releaseCloningResolve = resolve;
    });

    const handlers = createStubStageHandlers({
      onStage: async (stage) => {
        ranStages.push(stage);
        if (stage === 'cloning') {
          cloningEnteredResolve?.();
          await releaseCloning;
        }
      },
    });

    const pipelinePromise = runJobPipeline(
      dbHandle.db,
      job.id,
      { jobId: job.id, repoId: repo.id, repoUrl: repo.url },
      handlers,
      { cloneRootDir },
    );

    await cloningEntered;
    const cancelResult = await cancelJob(dbHandle.db, job.id, { cloneRootDir });
    expect(cancelResult.job.status).toBe('cancelled');
    expect(cancelResult.job.errorCode).toBe('JOB_CANCELLED');

    releaseCloningResolve?.();
    const finalJob = await pipelinePromise;
    expect(finalJob.status).toBe('cancelled');
    // Subsequent stages (parsing..verifying) must NOT have executed
    expect(ranStages).toEqual(['cloning']);

    // .clones/ directory must be cleaned up
    await expect(fs.stat(cloneRootDir)).rejects.toThrow();
  });
});
