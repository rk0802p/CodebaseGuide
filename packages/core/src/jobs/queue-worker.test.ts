import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { createJob, getJobById } from './job-store.js';
import { type JobQueueClient, createJobQueue } from './queue.js';
import {
  type ActiveExecutionStage,
  createStubStageHandlers,
  startWorkerConsumer,
} from './worker-runner.js';

const TEST_QUEUE_SCHEMA = 'pgboss_worker_vitest';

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

describe('Queue and worker process integration', () => {
  let dbHandle: DatabaseClient;
  let testDbUrl: string;
  const activeQueues: JobQueueClient[] = [];

  beforeAll(() => {
    const config = loadConfig();
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for queue-worker tests');
    }
    testDbUrl = config.testDatabaseUrl;
    dbHandle = createDb(testDbUrl);
  });

  beforeEach(async () => {
    await resetTestDatabase(testDbUrl);
  });

  afterAll(async () => {
    for (const queue of activeQueues) {
      await queue.stop({ graceful: false, timeout: 2000 }).catch(() => undefined);
    }
    await dbHandle.close();
  });

  it('enqueues a job, runs all stub stages in order, and marks the job done', async () => {
    const queueName = `index-repo-happy-${Date.now()}`;
    const queue = createJobQueue({
      connectionString: testDbUrl,
      schema: TEST_QUEUE_SCHEMA,
      supervise: false,
      queueName,
    });
    activeQueues.push(queue);
    await queue.start();

    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/worker-happy',
      owner: 'example',
      name: 'worker-happy',
      status: 'pending',
    });
    const job = await createJob(dbHandle.db, { repoId: repo.id });

    const executedStages: ActiveExecutionStage[] = [];
    const consumer = await startWorkerConsumer({
      db: dbHandle.db,
      queue,
      concurrency: 2,
      pollingIntervalSeconds: 0.5,
      handlers: createStubStageHandlers({
        onStage: (stage) => {
          executedStages.push(stage);
        },
      }),
    });

    const bossJobId = await queue.enqueueIndexRepo({
      jobId: job.id,
      repoId: repo.id,
      repoUrl: repo.url,
    });

    const doneJob = await waitFor(async () => {
      const current = await getJobById(dbHandle.db, job.id);
      return current?.status === 'done' ? current : null;
    });

    expect(doneJob.status).toBe('done');
    expect(doneJob.progressPct).toBe(100);
    expect(executedStages).toEqual([
      'cloning',
      'parsing',
      'graphing',
      'indexing',
      'summarizing',
      'planning',
      'verifying',
    ]);

    const [bossJob] = await queue.boss.findJobs(queueName, { id: bossJobId });
    expect(bossJob?.state).toBe('completed');

    await consumer.stop({ graceful: true, timeout: 5000 });
    await queue.boss.deleteQueue(queueName).catch(() => undefined);
  }, 20_000);

  it('gracefully finishes active job on stop and leaves queued jobs persisted across restart', async () => {
    const queueName = `index-repo-shutdown-${Date.now()}`;
    const producerQueue = createJobQueue({
      connectionString: testDbUrl,
      schema: TEST_QUEUE_SCHEMA,
      supervise: false,
      queueName,
    });
    const worker1Queue = createJobQueue({
      connectionString: testDbUrl,
      schema: TEST_QUEUE_SCHEMA,
      supervise: false,
      queueName,
    });
    const worker2Queue = createJobQueue({
      connectionString: testDbUrl,
      schema: TEST_QUEUE_SCHEMA,
      supervise: false,
      queueName,
    });
    activeQueues.push(producerQueue, worker1Queue, worker2Queue);

    await producerQueue.start();
    await worker1Queue.start();

    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/worker-shutdown',
      owner: 'example',
      name: 'worker-shutdown',
      status: 'pending',
    });
    const job1 = await createJob(dbHandle.db, { repoId: repo.id });
    const job2 = await createJob(dbHandle.db, { repoId: repo.id });

    let job1StartedResolve: (() => void) | undefined;
    const job1Started = new Promise<void>((resolve) => {
      job1StartedResolve = resolve;
    });

    let releaseJob1Resolve: (() => void) | undefined;
    const releaseJob1 = new Promise<void>((resolve) => {
      releaseJob1Resolve = resolve;
    });

    const consumer1 = await startWorkerConsumer({
      db: dbHandle.db,
      queue: worker1Queue,
      concurrency: 1,
      pollingIntervalSeconds: 0.5,
      handlers: createStubStageHandlers({
        onStage: async (stage, activeJob) => {
          if (activeJob.id === job1.id && stage === 'cloning') {
            job1StartedResolve?.();
            await releaseJob1;
          }
        },
      }),
    });

    // Enqueue job1 and wait until worker1 is actively executing it
    await producerQueue.enqueueIndexRepo({
      jobId: job1.id,
      repoId: repo.id,
      repoUrl: repo.url,
    });
    await job1Started;

    // Enqueue job2 while worker1 (concurrency=1) is busy with job1, then trigger graceful shutdown
    await producerQueue.enqueueIndexRepo({
      jobId: job2.id,
      repoId: repo.id,
      repoUrl: repo.url,
    });

    const stopPromise = consumer1.stop({ graceful: true, timeout: 10_000 });
    // Release job1 so graceful shutdown lets it finish cleanly
    releaseJob1Resolve?.();
    await stopPromise;

    const job1AfterStop = await getJobById(dbHandle.db, job1.id);
    const job2AfterStop = await getJobById(dbHandle.db, job2.id);
    expect(job1AfterStop?.status).toBe('done');
    expect(job2AfterStop?.status).toBe('queued');

    // Restart a new worker on the same queue: job2 must survive and complete
    await worker2Queue.start();
    const consumer2 = await startWorkerConsumer({
      db: dbHandle.db,
      queue: worker2Queue,
      concurrency: 1,
      pollingIntervalSeconds: 0.5,
      handlers: createStubStageHandlers(),
    });

    const job2Done = await waitFor(async () => {
      const current = await getJobById(dbHandle.db, job2.id);
      return current?.status === 'done' ? current : null;
    });
    expect(job2Done.status).toBe('done');

    await consumer2.stop({ graceful: true, timeout: 5000 });
    await producerQueue.boss.deleteQueue(queueName).catch(() => undefined);
    await producerQueue.stop({ graceful: true, timeout: 5000 });
  }, 25_000);
});
