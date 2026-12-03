import type pg from 'pg';
import type { AppDatabase } from '../db/client.js';
import { AppError } from '../errors.js';
import type { Logger } from '../logger.js';
import { JobNotFoundError, type JobRecord, getJobById, transitionJob } from './job-store.js';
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

/**
 * Executes the pipeline stages for a job starting from its current persisted state
 * (`queued` or any active stage) through `done`, persisting transitions at each step.
 *
 * @param db - Drizzle database handle.
 * @param jobId - Job UUID.
 * @param payload - Enqueued job payload.
 * @param handlers - Stage handler implementations.
 * @param options - Optional abort signal and logger.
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

  for (let i = startIndex; i < ACTIVE_EXECUTION_STAGES.length; i++) {
    const stage = ACTIVE_EXECUTION_STAGES[i];
    if (!stage) {
      continue;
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
      const errorCode = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
      const errorMessage = err instanceof Error ? err.message : String(err);
      options?.logger?.error({ jobId, stage, errorCode, errorMessage }, 'Pipeline stage failed');
      const failedJob = await transitionJob(db, jobId, 'failed', {
        errorCode,
        errorMessage,
        message: `Failed during ${stage}`,
      });
      await notifyJobProgress(failedJob, options);
      throw err;
    }
  }

  const doneJob = await transitionJob(db, jobId, 'done', {
    message: 'Indexing complete',
  });
  await notifyJobProgress(doneJob, options);
  return doneJob;
}

export interface StartWorkerConsumerOptions {
  db: AppDatabase;
  queue: JobQueueClient;
  handlers: StageHandlers;
  concurrency: number;
  pollingIntervalSeconds?: number;
  logger?: Logger;
}

export interface WorkerConsumerHandle {
  stop: (options?: JobQueueStopOptions) => Promise<void>;
}

/**
 * Registers a `pg-boss` worker on the index-repo queue with configured concurrency
 * and graceful shutdown support.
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
    },
    async (bossJobs) => {
      for (const bossJob of bossJobs) {
        const payload = IndexRepoJobPayloadSchema.parse(bossJob.data);
        await runJobPipeline(options.db, payload.jobId, payload, options.handlers, {
          signal: controller.signal,
          ...(options.logger ? { logger: options.logger } : {}),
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
