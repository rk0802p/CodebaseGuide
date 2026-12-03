import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDatabase } from '../db/client.js';
import { jobs } from '../db/schema.js';
import { AppError } from '../errors.js';
import {
  InvalidJobTransitionError,
  JobStageSchema,
  type JobStatus,
  JobStatusSchema,
  STAGE_DEFAULT_PROGRESS,
  assertLegalJobTransition,
  isTerminalJobStatus,
} from './state-machine.js';

export const CreateJobInputSchema = z.object({
  repoId: z.string().uuid(),
  message: z.string().max(1000).nullable().optional(),
});
export type CreateJobInput = z.infer<typeof CreateJobInputSchema>;

export const TransitionJobOptionsSchema = z.object({
  progressPct: z.number().int().min(0).max(100).optional(),
  message: z.string().max(1000).nullable().optional(),
  errorCode: z.string().min(1).max(100).nullable().optional(),
  errorMessage: z.string().max(4000).nullable().optional(),
  partial: z.boolean().optional(),
  now: z.date().optional(),
});
export type TransitionJobOptions = z.infer<typeof TransitionJobOptionsSchema>;

export const UpdateJobProgressInputSchema = z.object({
  progressPct: z.number().int().min(0).max(100),
  message: z.string().max(1000).nullable().optional(),
  partial: z.boolean().optional(),
  now: z.date().optional(),
});
export type UpdateJobProgressInput = z.infer<typeof UpdateJobProgressInputSchema>;

export interface JobRecord {
  id: string;
  repoId: string;
  status: JobStatus;
  stage: ReturnType<typeof JobStageSchema.parse>;
  progressPct: number;
  message: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  partial: boolean;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  updatedAt: Date;
}

/**
 * Thrown when a referenced job ID does not exist.
 */
export class JobNotFoundError extends AppError {
  public readonly jobId: string;

  /**
   * Creates a JobNotFoundError.
   *
   * @param jobId - Missing job UUID.
   */
  public constructor(jobId: string) {
    super('NOT_FOUND', `Job not found: ${jobId}`);
    this.jobId = jobId;
  }
}

function toJobRecord(row: typeof jobs.$inferSelect): JobRecord {
  return {
    id: row.id,
    repoId: row.repoId,
    status: JobStatusSchema.parse(row.status),
    stage: JobStageSchema.parse(row.stage),
    progressPct: row.progressPct,
    message: row.message,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    partial: row.partial,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Creates a new job in the `queued` state.
 *
 * @param db - Drizzle database handle.
 * @param input - Job creation parameters.
 * @returns The newly created job record.
 */
export async function createJob(db: AppDatabase, input: CreateJobInput): Promise<JobRecord> {
  const parsed = CreateJobInputSchema.parse(input);
  const [row] = await db
    .insert(jobs)
    .values({
      repoId: parsed.repoId,
      status: 'queued',
      stage: 'queued',
      progressPct: STAGE_DEFAULT_PROGRESS.queued,
      message: parsed.message ?? null,
      partial: false,
    })
    .returning();

  if (!row) {
    throw new AppError('INTERNAL_ERROR', 'Failed to insert job row');
  }
  return toJobRecord(row);
}

/**
 * Fetches a job by ID, returning `null` if not found.
 *
 * @param db - Drizzle database handle.
 * @param jobId - Job UUID.
 * @returns The job record or `null`.
 */
export async function getJobById(db: AppDatabase, jobId: string): Promise<JobRecord | null> {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
  return row ? toJobRecord(row) : null;
}

/**
 * Lists jobs for a repository ordered newest-first.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Repository UUID.
 * @returns Ordered list of job records.
 */
export async function listJobsByRepo(db: AppDatabase, repoId: string): Promise<JobRecord[]> {
  const rows = await db
    .select()
    .from(jobs)
    .where(eq(jobs.repoId, repoId))
    .orderBy(desc(jobs.createdAt));
  return rows.map(toJobRecord);
}

/**
 * Transitions a job to a new state, enforcing legal state-machine transitions
 * and updating stage, progress, error fields, and timestamps atomically.
 *
 * @param db - Drizzle database handle.
 * @param jobId - Job UUID.
 * @param toStatus - Target job status.
 * @param options - Optional progress, message, error metadata, and timestamp.
 * @returns The updated job record.
 * @throws {JobNotFoundError} When the job does not exist.
 * @throws {InvalidJobTransitionError} When the transition is illegal or races with another update.
 */
export async function transitionJob(
  db: AppDatabase,
  jobId: string,
  toStatus: JobStatus,
  options?: TransitionJobOptions,
): Promise<JobRecord> {
  const validatedTo = JobStatusSchema.parse(toStatus);
  const parsedOptions = TransitionJobOptionsSchema.parse(options ?? {});
  const now = parsedOptions.now ?? new Date();

  const existing = await getJobById(db, jobId);
  if (!existing) {
    throw new JobNotFoundError(jobId);
  }

  assertLegalJobTransition(existing.status, validatedTo);

  const nextStage =
    validatedTo === 'failed' || validatedTo === 'cancelled'
      ? existing.stage
      : JobStageSchema.parse(validatedTo);

  const nextProgressPct =
    parsedOptions.progressPct !== undefined
      ? parsedOptions.progressPct
      : validatedTo === 'failed' || validatedTo === 'cancelled'
        ? existing.progressPct
        : STAGE_DEFAULT_PROGRESS[nextStage];

  const nextStartedAt =
    existing.startedAt ?? (validatedTo !== 'failed' && validatedTo !== 'cancelled' ? now : null);

  const nextFinishedAt = isTerminalJobStatus(validatedTo) ? now : existing.finishedAt;

  const nextErrorCode =
    parsedOptions.errorCode !== undefined
      ? parsedOptions.errorCode
      : validatedTo === 'cancelled'
        ? 'JOB_CANCELLED'
        : existing.errorCode;

  const nextErrorMessage =
    parsedOptions.errorMessage !== undefined ? parsedOptions.errorMessage : existing.errorMessage;

  const [updated] = await db
    .update(jobs)
    .set({
      status: validatedTo,
      stage: nextStage,
      progressPct: nextProgressPct,
      message: parsedOptions.message !== undefined ? parsedOptions.message : existing.message,
      errorCode: nextErrorCode,
      errorMessage: nextErrorMessage,
      partial: parsedOptions.partial ?? existing.partial,
      startedAt: nextStartedAt,
      finishedAt: nextFinishedAt,
      updatedAt: now,
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.status, existing.status)))
    .returning();

  if (!updated) {
    throw new InvalidJobTransitionError(
      existing.status,
      validatedTo,
      'concurrent state modification detected',
    );
  }

  return toJobRecord(updated);
}

/**
 * Updates progress percentage and message for an active (non-terminal) job
 * without changing its state.
 *
 * @param db - Drizzle database handle.
 * @param jobId - Job UUID.
 * @param input - Progress update fields.
 * @returns The updated job record.
 * @throws {JobNotFoundError} When the job does not exist.
 * @throws {InvalidJobTransitionError} When the job is already in a terminal state.
 */
export async function updateJobProgress(
  db: AppDatabase,
  jobId: string,
  input: UpdateJobProgressInput,
): Promise<JobRecord> {
  const parsed = UpdateJobProgressInputSchema.parse(input);
  const now = parsed.now ?? new Date();

  const existing = await getJobById(db, jobId);
  if (!existing) {
    throw new JobNotFoundError(jobId);
  }

  if (isTerminalJobStatus(existing.status)) {
    throw new InvalidJobTransitionError(
      existing.status,
      existing.status,
      `cannot update progress in terminal state ${existing.status}`,
    );
  }

  const [updated] = await db
    .update(jobs)
    .set({
      progressPct: parsed.progressPct,
      message: parsed.message !== undefined ? parsed.message : existing.message,
      partial: parsed.partial ?? existing.partial,
      updatedAt: now,
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.status, existing.status)))
    .returning();

  if (!updated) {
    throw new InvalidJobTransitionError(
      existing.status,
      existing.status,
      'concurrent state modification detected',
    );
  }

  return toJobRecord(updated);
}
