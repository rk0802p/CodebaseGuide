import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TEST_SCHEMA = 'pgboss_vitest';

function getTestDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error('TEST_DATABASE_URL must be set in environment / .env');
  }
  return url;
}

async function waitForJobState(
  boss: PgBoss,
  queue: string,
  id: string,
  targetState: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [job] = await boss.findJobs(queue, { id });
    if (job && job.state === targetState) {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const [last] = await boss.findJobs(queue, { id });
  throw new Error(
    `Timed out waiting for job ${id} to reach "${targetState}" (last state: ${last?.state ?? 'missing'})`,
  );
}

describe('pg-boss integration on codetour_test', () => {
  let boss: PgBoss;

  beforeAll(async () => {
    boss = new PgBoss({
      connectionString: getTestDatabaseUrl(),
      schema: TEST_SCHEMA,
      supervise: false,
    });
    await boss.start();
  }, 20_000);

  afterAll(async () => {
    await boss.stop({ graceful: true, timeout: 5000 });
  }, 15_000);

  it('enqueues and completes a job', async () => {
    const queue = `complete-${Date.now()}`;
    await boss.createQueue(queue);

    const seen: unknown[] = [];
    await boss.work(queue, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
      for (const job of jobs) {
        seen.push(job.data);
      }
    });

    const jobId = await boss.send(queue, { task: 'index-repo' });
    expect(jobId).toBeTruthy();
    if (!jobId) throw new Error('Expected jobId');

    const job = await waitForJobState(boss, queue, jobId, 'completed');
    expect(job.state).toBe('completed');
    expect(seen).toEqual([{ task: 'index-repo' }]);

    await boss.offWork(queue);
    await boss.deleteQueue(queue);
  }, 20_000);

  it('retries a job after a deliberately thrown error and then completes', async () => {
    const queue = `retry-${Date.now()}`;
    await boss.createQueue(queue, { retryLimit: 2, retryDelay: 1 });

    let attempts = 0;
    await boss.work(queue, { pollingIntervalSeconds: 0.5 }, async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('deliberate failure on attempt 1');
      }
    });

    const jobId = await boss.send(queue, { step: 'retry-test' });
    expect(jobId).toBeTruthy();
    if (!jobId) throw new Error('Expected jobId');

    const job = await waitForJobState(boss, queue, jobId, 'completed');
    expect(job.state).toBe('completed');
    expect(attempts).toBe(2);
    expect(job.retryCount).toBe(1);

    await boss.offWork(queue);
    await boss.deleteQueue(queue);
  }, 20_000);

  it('persists a queued job across a worker restart', async () => {
    const queue = `restart-${Date.now()}`;
    await boss.createQueue(queue);

    const worker1 = new PgBoss({
      connectionString: getTestDatabaseUrl(),
      schema: TEST_SCHEMA,
      supervise: false,
      migrate: false,
    });
    await worker1.start();

    const jobId = await worker1.send(queue, { persisted: true });
    expect(jobId).toBeTruthy();
    if (!jobId) throw new Error('Expected jobId');

    // Stop worker1 before any work() handler is attached
    await worker1.stop({ graceful: true, timeout: 5000 });

    // Start a fresh worker2 instance and confirm it picks up the persisted job
    const worker2 = new PgBoss({
      connectionString: getTestDatabaseUrl(),
      schema: TEST_SCHEMA,
      supervise: false,
      migrate: false,
    });
    await worker2.start();

    let handled = false;
    await worker2.work(queue, { pollingIntervalSeconds: 0.5 }, async () => {
      handled = true;
    });

    const job = await waitForJobState(worker2, queue, jobId, 'completed');
    expect(job.state).toBe('completed');
    expect(handled).toBe(true);

    await worker2.offWork(queue);
    await worker2.stop({ graceful: true, timeout: 5000 });
    await boss.deleteQueue(queue);
  }, 25_000);

  it('gracefully shuts down while a job is active without leaving it stuck', async () => {
    const queue = `shutdown-${Date.now()}`;
    await boss.createQueue(queue);

    const worker = new PgBoss({
      connectionString: getTestDatabaseUrl(),
      schema: TEST_SCHEMA,
      supervise: false,
      migrate: false,
    });
    await worker.start();

    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    await worker.work(queue, { pollingIntervalSeconds: 0.5 }, async () => {
      startedResolve();
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    const jobId = await worker.send(queue, { graceful: true });
    expect(jobId).toBeTruthy();
    if (!jobId) throw new Error('Expected jobId');

    await started;
    await worker.stop({ graceful: true, timeout: 5000 });

    const [job] = await boss.findJobs(queue, { id: jobId });
    expect(job?.state).toBe('completed');

    await boss.deleteQueue(queue);
  }, 20_000);
});
