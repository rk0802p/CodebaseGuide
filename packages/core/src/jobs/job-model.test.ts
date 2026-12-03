import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import {
  createJob,
  getJobById,
  listJobsByRepo,
  transitionJob,
  updateJobProgress,
} from './job-store.js';
import {
  InvalidJobTransitionError,
  JOB_STATES,
  type JobStatus,
  PIPELINE_STAGES,
  TERMINAL_JOB_STATES,
  assertLegalJobTransition,
  isLegalJobTransition,
  isTerminalJobStatus,
} from './state-machine.js';

describe('Job state machine (pure)', () => {
  it('allows the exact linear pipeline transitions from queued to done', () => {
    for (let i = 0; i < PIPELINE_STAGES.length - 1; i++) {
      const from = PIPELINE_STAGES[i];
      const to = PIPELINE_STAGES[i + 1];
      if (!from || !to) {
        throw new Error('Unexpected undefined stage');
      }
      expect(isLegalJobTransition(from, to)).toBe(true);
      expect(() => assertLegalJobTransition(from, to)).not.toThrow();
    }
  });

  it('allows transitioning from any non-terminal state to failed or cancelled', () => {
    for (const state of JOB_STATES) {
      if (isTerminalJobStatus(state)) {
        continue;
      }
      expect(isLegalJobTransition(state, 'failed')).toBe(true);
      expect(isLegalJobTransition(state, 'cancelled')).toBe(true);
    }
  });

  it('rejects skipping stages, backwards transitions, and self-transitions', () => {
    const illegalPairs: Array<[JobStatus, JobStatus]> = [
      ['queued', 'queued'],
      ['queued', 'parsing'],
      ['queued', 'done'],
      ['cloning', 'queued'],
      ['cloning', 'graphing'],
      ['parsing', 'cloning'],
      ['parsing', 'parsing'],
      ['indexing', 'summarizing'],
      ['verifying', 'planning'],
    ];

    // indexing -> summarizing IS legal, so replace with indexing -> planning
    illegalPairs[7] = ['indexing', 'planning'];

    for (const [from, to] of illegalPairs) {
      expect(isLegalJobTransition(from, to)).toBe(false);
      expect(() => assertLegalJobTransition(from, to)).toThrow(InvalidJobTransitionError);
    }
  });

  it('enforces that terminal states (done, failed, cancelled) are final', () => {
    for (const terminal of TERMINAL_JOB_STATES) {
      expect(isTerminalJobStatus(terminal)).toBe(true);
      for (const target of JOB_STATES) {
        expect(isLegalJobTransition(terminal, target)).toBe(false);
        expect(() => assertLegalJobTransition(terminal, target)).toThrow(InvalidJobTransitionError);
      }
    }
  });
});

describe('Job store persistence', () => {
  let dbHandle: DatabaseClient;
  let testDbUrl: string;

  beforeAll(() => {
    const config = loadConfig();
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for job-model tests');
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

  it('persists full happy-path lifecycle with stage progress and timestamps', async () => {
    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/app',
      owner: 'example',
      name: 'app',
      status: 'pending',
    });

    const created = await createJob(dbHandle.db, {
      repoId: repo.id,
      message: 'Queued for indexing',
    });

    expect(created.status).toBe('queued');
    expect(created.stage).toBe('queued');
    expect(created.progressPct).toBe(0);
    expect(created.startedAt).toBeNull();
    expect(created.finishedAt).toBeNull();

    const t1 = new Date('2026-01-01T00:00:01.000Z');
    const cloning = await transitionJob(dbHandle.db, created.id, 'cloning', {
      message: 'Cloning repository',
      now: t1,
    });
    expect(cloning.status).toBe('cloning');
    expect(cloning.stage).toBe('cloning');
    expect(cloning.progressPct).toBe(5);
    expect(cloning.startedAt?.toISOString()).toBe(t1.toISOString());
    expect(cloning.finishedAt).toBeNull();

    const updatedProgress = await updateJobProgress(dbHandle.db, created.id, {
      progressPct: 12,
      message: 'Clone 50% complete',
    });
    expect(updatedProgress.progressPct).toBe(12);
    expect(updatedProgress.message).toBe('Clone 50% complete');

    const stages: JobStatus[] = [
      'parsing',
      'graphing',
      'indexing',
      'summarizing',
      'planning',
      'verifying',
    ];
    let current = updatedProgress;
    for (const stage of stages) {
      current = await transitionJob(dbHandle.db, current.id, stage);
      expect(current.status).toBe(stage);
      expect(current.stage).toBe(stage);
      expect(current.finishedAt).toBeNull();
    }

    const tDone = new Date('2026-01-01T00:05:00.000Z');
    const done = await transitionJob(dbHandle.db, current.id, 'done', {
      message: 'All stages complete',
      now: tDone,
    });
    expect(done.status).toBe('done');
    expect(done.stage).toBe('done');
    expect(done.progressPct).toBe(100);
    expect(done.startedAt?.toISOString()).toBe(t1.toISOString());
    expect(done.finishedAt?.toISOString()).toBe(tDone.toISOString());

    // Terminal state rejects any further transition or progress update
    await expect(transitionJob(dbHandle.db, done.id, 'failed')).rejects.toThrow(
      InvalidJobTransitionError,
    );
    await expect(updateJobProgress(dbHandle.db, done.id, { progressPct: 50 })).rejects.toThrow(
      InvalidJobTransitionError,
    );

    const fetched = await getJobById(dbHandle.db, done.id);
    expect(fetched?.status).toBe('done');
    const repoJobs = await listJobsByRepo(dbHandle.db, repo.id);
    expect(repoJobs).toHaveLength(1);
    expect(repoJobs[0]?.id).toBe(done.id);
  });

  it('records stage, errorCode, errorMessage, and finishedAt on failure and rejects further transitions', async () => {
    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/fail',
      owner: 'example',
      name: 'fail',
      status: 'pending',
    });

    const job = await createJob(dbHandle.db, { repoId: repo.id });
    await transitionJob(dbHandle.db, job.id, 'cloning');
    await transitionJob(dbHandle.db, job.id, 'parsing', { progressPct: 22 });

    const tFail = new Date('2026-01-01T00:02:00.000Z');
    const failed = await transitionJob(dbHandle.db, job.id, 'failed', {
      errorCode: 'PARSE_TIMEOUT',
      errorMessage: 'Tree-sitter timed out on generated bundle',
      partial: true,
      now: tFail,
    });

    expect(failed.status).toBe('failed');
    expect(failed.stage).toBe('parsing');
    expect(failed.progressPct).toBe(22);
    expect(failed.errorCode).toBe('PARSE_TIMEOUT');
    expect(failed.errorMessage).toBe('Tree-sitter timed out on generated bundle');
    expect(failed.partial).toBe(true);
    expect(failed.finishedAt?.toISOString()).toBe(tFail.toISOString());

    await expect(transitionJob(dbHandle.db, failed.id, 'graphing')).rejects.toThrow(
      InvalidJobTransitionError,
    );
    await expect(transitionJob(dbHandle.db, failed.id, 'cancelled')).rejects.toThrow(
      InvalidJobTransitionError,
    );
  });

  it('records JOB_CANCELLED on cancellation and rejects illegal jumps', async () => {
    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/cancel',
      owner: 'example',
      name: 'cancel',
      status: 'pending',
    });

    const job = await createJob(dbHandle.db, { repoId: repo.id });

    await expect(transitionJob(dbHandle.db, job.id, 'indexing')).rejects.toThrow(
      InvalidJobTransitionError,
    );

    const cancelled = await transitionJob(dbHandle.db, job.id, 'cancelled', {
      message: 'Cancelled by user',
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.stage).toBe('queued');
    expect(cancelled.errorCode).toBe('JOB_CANCELLED');
    expect(cancelled.finishedAt).not.toBeNull();

    await expect(transitionJob(dbHandle.db, cancelled.id, 'cloning')).rejects.toThrow(
      InvalidJobTransitionError,
    );
  });
});
