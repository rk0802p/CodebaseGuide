import fs from 'node:fs/promises';
import type pg from 'pg';
import type { AppDatabase } from '../db/client.js';
import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';
import {
  JobNotFoundError,
  type JobRecord,
  getJobById,
  transitionJob,
  updateJobProgress,
} from './job-store.js';
import {
  type JobProgressEvent,
  emitJobProgressNotification,
  jobRecordToProgressEvent,
} from './progress-events.js';
import {
  type IndexRepoJobPayload,
  IndexRepoJobPayloadSchema,
  type JobQueueClient,
  type JobQueueStopOptions,
} from './queue.js';
import { isTerminalJobStatus } from './state-machine.js';

/**
 * Ordered execution stages run by the worker between `queued` and `done`.
 */
export const ACTIVE_EXECUTION_STAGES = [
  'cloning',
  'parsing',
  'graphing',
  'indexing',
  'summarizing',
  'planning',
  'verifying',
] as const;

export type ActiveExecutionStage = (typeof ACTIVE_EXECUTION_STAGES)[number];

/**
 * Default typed error codes emitted when a stage fails without a more specific `AppError`.
 */
export const STAGE_FAILURE_CODES: Readonly<Record<ActiveExecutionStage, string>> = {
  cloning: 'CLONING_FAILED',
  parsing: 'PARSING_FAILED',
  graphing: 'GRAPHING_FAILED',
  indexing: 'INDEXING_FAILED',
  summarizing: 'SUMMARIZING_FAILED',
  planning: 'PLANNING_FAILED',
  verifying: 'VERIFYING_FAILED',
};

/**
 * Typed error for stage failures, carrying stage, partial-result, and retryability flags.
 */
export class StageExecutionError extends AppError {
  public readonly stage: ActiveExecutionStage;
  public readonly partial: boolean;
  public readonly retryable: boolean;

  public constructor(
    stage: ActiveExecutionStage,
    code: string,
    message: string,
    options?: { partial?: boolean; retryable?: boolean; cause?: unknown },
  ) {
    super(code, message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.stage = stage;
    this.partial = options?.partial ?? false;
    this.retryable = options?.retryable ?? true;
  }
}

export interface StageContext {
  readonly job: JobRecord;
  readonly payload: IndexRepoJobPayload;
  readonly db: AppDatabase;
  readonly signal: AbortSignal;
}

export type StageHandler = (ctx: StageContext) => Promise<void>;
export type StageHandlers = Record<ActiveExecutionStage, StageHandler>;

export interface StubStageHandlersOptions {
  delayMs?: number;
  onStage?: (stage: ActiveExecutionStage, job: JobRecord) => void | Promise<void>;
}

/**
 * Creates lightweight stub stage handlers for queue and worker integration tests.
 *
 * @param options - Optional per-stage delay and hook callback.
 * @returns Complete `StageHandlers` map.
 */
export function createStubStageHandlers(options?: StubStageHandlersOptions): StageHandlers {
  const delayMs = options?.delayMs ?? 0;

  const makeHandler =
    (stage: ActiveExecutionStage): StageHandler =>
    async ({ job }) => {
      if (options?.onStage) {
        await options.onStage(stage, job);
      }
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    };

  return {
    cloning: makeHandler('cloning'),
    parsing: makeHandler('parsing'),
    graphing: makeHandler('graphing'),
    indexing: makeHandler('indexing'),
    summarizing: makeHandler('summarizing'),
    planning: makeHandler('planning'),
    verifying: makeHandler('verifying'),
  };
}

export interface RunJobPipelineOptions {
  signal?: AbortSignal;
  logger?: Logger;
  notifyPool?: pg.Pool;
  onProgress?: (event: JobProgressEvent) => void | Promise<void>;
  attempt?: number;
  maxAttempts?: number;
  cloneRootDir?: string;
}

async function notifyJobProgress(job: JobRecord, options?: RunJobPipelineOptions): Promise<void> {
  const event = jobRecordToProgressEvent(job);
  if (options?.notifyPool) {
    await emitJobProgressNotification(options.notifyPool, event).catch(() => undefined);
  }
  if (options?.onProgress) {
    await options.onProgress(event);
  }
}

async function cleanupCloneRootDir(cloneRootDir: string | undefined): Promise<void> {
  if (!cloneRootDir) {
    return;
  }
  await fs.rm(cloneRootDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Executes the pipeline stages for a job starting from its current persisted state
 * (`queued` or any active stage) through `done`, persisting transitions, typed failures,
 * partial flags, and cancellation checks at each step.
 *
 * @param db - Drizzle database handle.
 * @param jobId - Job UUID.
 * @param payload - Enqueued job payload.
 * @param handlers - Stage handler implementations.
 * @param options - Optional abort signal, retry attempt metadata, and progress hooks.
 * @returns The final persisted `JobRecord`.
 * @throws {JobNotFoundError} When the job row does not exist.
 */
export async function runJobPipeline(
  db: AppDatabase,
  jobId: string,
  payload: IndexRepoJobPayload,
  handlers: StageHandlers,
  options?: RunJobPipelineOptions,
): Promise<JobRecord> {
  const signal = options?.signal ?? new AbortController().signal;
  let job = await getJobById(db, jobId);
  if (!job) {
    throw new JobNotFoundError(jobId);
  }
  if (isTerminalJobStatus(job.status)) {
    return job;
  }

  if (job.status === 'queued') {
    job = await transitionJob(db, jobId, 'cloning', {
      message: 'Starting cloning stage',
    });
    await notifyJobProgress(job, options);
  }

  const startIndex = ACTIVE_EXECUTION_STAGES.indexOf(job.status as ActiveExecutionStage);
  if (startIndex < 0) {
    throw new AppError('INVALID_JOB_STATE', `Unexpected active job status: ${job.status}`);
  }

  const attempt = options?.attempt ?? 1;
  const maxAttempts = options?.maxAttempts ?? 1;

  for (let i = startIndex; i < ACTIVE_EXECUTION_STAGES.length; i++) {
    const stage = ACTIVE_EXECUTION_STAGES[i];
    if (!stage) {
      continue;
    }

    const latest = await getJobById(db, jobId);
    if (latest?.status === 'cancelled' || signal.aborted) {
      await cleanupCloneRootDir(options?.cloneRootDir);
      if (latest && latest.status === 'cancelled') {
        return latest;
      }
      const cancelled = await transitionJob(db, jobId, 'cancelled', {
        errorCode: 'JOB_CANCELLED',
        message: 'Cancelled by user',
      });
      await notifyJobProgress(cancelled, options);
      return cancelled;
    }

    if (i > startIndex) {
      job = await transitionJob(db, jobId, stage, {
        message: `Running ${stage} stage`,
      });
      await notifyJobProgress(job, options);
    }

    try {
      await handlers[stage]({ job, payload, db, signal });
    } catch (err) {
      const postFailure = await getJobById(db, jobId);
      if (postFailure?.status === 'cancelled') {
        await cleanupCloneRootDir(options?.cloneRootDir);
        return postFailure;
      }

      const errorCode = err instanceof AppError ? err.code : STAGE_FAILURE_CODES[stage];
      const errorMessage = err instanceof Error ? err.message : String(err);
      const retryable = err instanceof StageExecutionError ? err.retryable : true;
      const hasMoreRetries = retryable && attempt < maxAttempts;

      if (hasMoreRetries) {
        options?.logger?.warn(
          { jobId, stage, attempt, maxAttempts, errorCode, errorMessage },
          'Pipeline stage failed; will retry',
        );
        const retryingJob = await updateJobProgress(db, jobId, {
          progressPct: job.progressPct,
          message: `Retrying ${stage} after error (attempt ${attempt}/${maxAttempts})`,
        });
        await notifyJobProgress(retryingJob, options);
        throw err;
      }

      const partial = (err instanceof StageExecutionError ? err.partial : false) || i > 0;
      options?.logger?.error(
        { jobId, stage, errorCode, errorMessage, partial },
        'Pipeline stage failed',
      );
      const failedJob = await transitionJob(db, jobId, 'failed', {
        errorCode,
        errorMessage,
        partial,
        message: `Failed during ${stage}`,
      });
      await notifyJobProgress(failedJob, options);
      throw err;
    }
  }

  const finalCheck = await getJobById(db, jobId);
  if (finalCheck?.status === 'cancelled') {
    await cleanupCloneRootDir(options?.cloneRootDir);
    return finalCheck;
  }

  const doneJob = await transitionJob(db, jobId, 'done', {
    message: 'Indexing complete',
  });
  await notifyJobProgress(doneJob, options);
  return doneJob;
}

export interface CancelJobOptions {
  queue?: JobQueueClient;
  cloneRootDir?: string;
  notifyPool?: pg.Pool;
}

export interface CancelJobResult {
  job: JobRecord;
  alreadyTerminal: boolean;
}

/**
 * Cancels a job in Postgres, cancels its `pg-boss` job if queued/active,
 * cleans up `.clones/` if configured, and emits a progress notification.
 *
 * @throws {JobNotFoundError} When `jobId` does not exist.
 */
export async function cancelJob(
  db: AppDatabase,
  jobId: string,
  options?: CancelJobOptions,
): Promise<CancelJobResult> {
  const existing = await getJobById(db, jobId);
  if (!existing) {
    throw new JobNotFoundError(jobId);
  }

  if (isTerminalJobStatus(existing.status)) {
    return { job: existing, alreadyTerminal: true };
  }

  if (options?.queue) {
    await options.queue.cancelJobInQueue(jobId);
  }

  const cancelled = await transitionJob(db, jobId, 'cancelled', {
    errorCode: 'JOB_CANCELLED',
    message: 'Cancelled by user',
  });

  await cleanupCloneRootDir(options?.cloneRootDir);

  if (options?.notifyPool) {
    await emitJobProgressNotification(
      options.notifyPool,
      jobRecordToProgressEvent(cancelled),
    ).catch(() => undefined);
  }

  return { job: cancelled, alreadyTerminal: false };
}

export interface StartWorkerConsumerOptions {
  db: AppDatabase;
  queue: JobQueueClient;
  handlers: StageHandlers;
  concurrency: number;
  pollingIntervalSeconds?: number;
  logger?: Logger;
  notifyPool?: pg.Pool;
  cloneRootDir?: string;
}

export interface WorkerConsumerHandle {
  stop: (options?: JobQueueStopOptions) => Promise<void>;
}

/**
 * Registers a `pg-boss` worker on the index-repo queue with configured concurrency,
 * bounded retry awareness, and graceful shutdown support.
 *
 * @param options - Database, queue, stage handlers, and concurrency settings.
 * @returns Handle with `stop({ graceful: true })` to drain active jobs cleanly.
 */
export async function startWorkerConsumer(
  options: StartWorkerConsumerOptions,
): Promise<WorkerConsumerHandle> {
  const controller = new AbortController();

  await options.queue.boss.work(
    options.queue.queueName,
    {
      batchSize: 1,
      localConcurrency: options.concurrency,
      pollingIntervalSeconds: options.pollingIntervalSeconds ?? 0.5,
      includeMetadata: true,
    },
    async (bossJobs) => {
      for (const bossJob of bossJobs) {
        const payload = IndexRepoJobPayloadSchema.parse(bossJob.data);
        const meta = bossJob as unknown as { retryCount?: number; retryLimit?: number };
        const attempt = (meta.retryCount ?? 0) + 1;
        const maxAttempts = (meta.retryLimit ?? options.queue.retryLimit) + 1;
        await runJobPipeline(options.db, payload.jobId, payload, options.handlers, {
          signal: controller.signal,
          attempt,
          maxAttempts,
          ...(options.logger ? { logger: options.logger } : {}),
          ...(options.notifyPool ? { notifyPool: options.notifyPool } : {}),
          ...(options.cloneRootDir ? { cloneRootDir: options.cloneRootDir } : {}),
        });
      }
    },
  );

  return {
    stop: async (stopOptions) => {
      await options.queue.stop(stopOptions);
    },
  };
}
