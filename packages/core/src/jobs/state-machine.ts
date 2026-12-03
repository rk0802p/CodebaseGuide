import { z } from 'zod';
import { AppError } from '../errors.js';

/**
 * All valid job statuses in the pipeline state machine.
 */
export const JOB_STATES = [
  'queued',
  'cloning',
  'parsing',
  'graphing',
  'indexing',
  'summarizing',
  'planning',
  'verifying',
  'done',
  'failed',
  'cancelled',
] as const;

export const JobStatusSchema = z.enum(JOB_STATES);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/**
 * Ordered non-failure pipeline stages from initial queue through completion.
 */
export const PIPELINE_STAGES = [
  'queued',
  'cloning',
  'parsing',
  'graphing',
  'indexing',
  'summarizing',
  'planning',
  'verifying',
  'done',
] as const;

export const JobStageSchema = z.enum(PIPELINE_STAGES);
export type JobStage = z.infer<typeof JobStageSchema>;

/**
 * Terminal job statuses from which no further transitions are allowed.
 */
export const TERMINAL_JOB_STATES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'done',
  'failed',
  'cancelled',
]);

/**
 * Default progress percentage upon entering each pipeline stage.
 */
export const STAGE_DEFAULT_PROGRESS: Readonly<Record<JobStage, number>> = {
  queued: 0,
  cloning: 5,
  parsing: 20,
  graphing: 35,
  indexing: 50,
  summarizing: 70,
  planning: 85,
  verifying: 95,
  done: 100,
};

/**
 * Explicit adjacency map of legal state transitions.
 */
export const LEGAL_JOB_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  queued: ['cloning', 'failed', 'cancelled'],
  cloning: ['parsing', 'failed', 'cancelled'],
  parsing: ['graphing', 'failed', 'cancelled'],
  graphing: ['indexing', 'failed', 'cancelled'],
  indexing: ['summarizing', 'failed', 'cancelled'],
  summarizing: ['planning', 'failed', 'cancelled'],
  planning: ['verifying', 'failed', 'cancelled'],
  verifying: ['done', 'failed', 'cancelled'],
  done: [],
  failed: [],
  cancelled: [],
};

/**
 * Thrown when a job state transition violates the pipeline state machine.
 */
export class InvalidJobTransitionError extends AppError {
  public readonly fromStatus: JobStatus;
  public readonly toStatus: JobStatus;

  /**
   * Creates an InvalidJobTransitionError.
   *
   * @param fromStatus - Current job status.
   * @param toStatus - Attempted target job status.
   * @param reason - Optional explanation of why the transition was rejected.
   */
  public constructor(fromStatus: JobStatus, toStatus: JobStatus, reason?: string) {
    const suffix = reason ? ` (${reason})` : '';
    super(
      'INVALID_JOB_TRANSITION',
      `Illegal job state transition: ${fromStatus} -> ${toStatus}${suffix}`,
    );
    this.fromStatus = fromStatus;
    this.toStatus = toStatus;
  }
}

/**
 * Returns true if the given status is terminal (`done`, `failed`, or `cancelled`).
 *
 * @param status - Job status to check.
 * @returns Whether the status is terminal.
 */
export function isTerminalJobStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATES.has(status);
}

/**
 * Returns true if transitioning from `from` to `to` is legal.
 *
 * @param from - Current job status.
 * @param to - Target job status.
 * @returns Whether the transition is allowed.
 */
export function isLegalJobTransition(from: JobStatus, to: JobStatus): boolean {
  return LEGAL_JOB_TRANSITIONS[from].includes(to);
}

/**
 * Asserts that transitioning from `from` to `to` is legal, throwing otherwise.
 *
 * @param from - Current job status.
 * @param to - Target job status.
 * @throws {InvalidJobTransitionError} If the transition is illegal or `from` is terminal.
 */
export function assertLegalJobTransition(from: JobStatus, to: JobStatus): void {
  if (isTerminalJobStatus(from)) {
    throw new InvalidJobTransitionError(from, to, `terminal state ${from} is final`);
  }
  if (!isLegalJobTransition(from, to)) {
    throw new InvalidJobTransitionError(from, to);
  }
}
