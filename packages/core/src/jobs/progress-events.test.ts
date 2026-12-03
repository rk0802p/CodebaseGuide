import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { createJob, transitionJob } from './job-store.js';
import {
  type JobProgressEvent,
  emitJobProgressNotification,
  jobRecordToProgressEvent,
  subscribeJobProgressEvents,
} from './progress-events.js';

describe('Job progress events (LISTEN/NOTIFY + DB fallback)', () => {
  let dbHandle: DatabaseClient;
  let testDbUrl: string;

  beforeAll(() => {
    const config = loadConfig();
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for progress-events tests');
    }
    testDbUrl = config.testDatabaseUrl;
    dbHandle = createDb(testDbUrl);
  });

  beforeEach(async () => {
    await resetTestDatabase(testDbUrl);
  });

  afterAll(async () => {
    await dbHandle.close();
  });

  it('returns null for unknown job IDs', async () => {
    const sub = await subscribeJobProgressEvents({
      connectionString: testDbUrl,
      db: dbHandle.db,
      jobId: '00000000-0000-4000-8000-000000000099',
      onEvent: () => undefined,
    });
    expect(sub).toBeNull();
  });

  it('delivers initial state, ordered NOTIFY events, ignores other jobs, and sends current state on reconnect', async () => {
    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/sse',
      owner: 'example',
      name: 'sse',
      status: 'pending',
    });
    const job1 = await createJob(dbHandle.db, { repoId: repo.id, message: 'Queued' });
    const job2 = await createJob(dbHandle.db, { repoId: repo.id, message: 'Other job' });

    const received: JobProgressEvent[] = [];
    const sub = await subscribeJobProgressEvents({
      connectionString: testDbUrl,
      db: dbHandle.db,
      jobId: job1.id,
      pollFallbackMs: 0,
      onEvent: (ev) => {
        received.push(ev);
      },
    });
    expect(sub).not.toBeNull();
    expect(received).toHaveLength(1);
    expect(received[0]?.stage).toBe('queued');

    // Emit an event for job2 — subscriber for job1 must NOT receive it
    const j2Cloning = await transitionJob(dbHandle.db, job2.id, 'cloning');
    await emitJobProgressNotification(dbHandle.pool, jobRecordToProgressEvent(j2Cloning));

    // Emit ordered transitions for job1
    const j1Cloning = await transitionJob(dbHandle.db, job1.id, 'cloning', {
      message: 'Cloning',
    });
    await emitJobProgressNotification(dbHandle.pool, jobRecordToProgressEvent(j1Cloning));

    const j1Parsing = await transitionJob(dbHandle.db, job1.id, 'parsing', {
      message: 'Parsing',
    });
    await emitJobProgressNotification(dbHandle.pool, jobRecordToProgressEvent(j1Parsing));

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(received.every((e) => e.jobId === job1.id)).toBe(true);
    expect(received.map((e) => e.stage)).toEqual(['queued', 'cloning', 'parsing']);

    await sub?.close();

    // Late subscriber / reconnect gets current DB state immediately ('parsing')
    const lateReceived: JobProgressEvent[] = [];
    const lateSub = await subscribeJobProgressEvents({
      connectionString: testDbUrl,
      db: dbHandle.db,
      jobId: job1.id,
      pollFallbackMs: 0,
      onEvent: (ev) => {
        lateReceived.push(ev);
      },
    });
    expect(lateReceived).toHaveLength(1);
    expect(lateReceived[0]?.stage).toBe('parsing');
    expect(lateReceived[0]?.pct).toBe(20);
    await lateSub?.close();
  });
});
