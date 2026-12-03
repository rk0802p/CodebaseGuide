import pg from 'pg';
import { z } from 'zod';
import type { AppDatabase } from '../db/client.js';
import { type JobRecord, getJobById } from './job-store.js';
import { JobStageSchema, JobStatusSchema, isTerminalJobStatus } from './state-machine.js';

export const JOB_PROGRESS_CHANNEL = 'codetour_job_progress';

export const JobProgressEventSchema = z.object({
  jobId: z.string().uuid(),
  status: JobStatusSchema,
  stage: JobStageSchema,
  pct: z.number().int().min(0).max(100),
  message: z.string().nullable(),
  partial: z.boolean().default(false),
  errorCode: z.string().nullable().optional(),
  timestamp: z.string(),
});
export type JobProgressEvent = z.infer<typeof JobProgressEventSchema>;

/**
 * Converts a persisted `JobRecord` into a safe, client-facing `JobProgressEvent`.
 */
export function jobRecordToProgressEvent(job: JobRecord): JobProgressEvent {
  return {
    jobId: job.id,
    status: job.status,
    stage: job.stage,
    pct: job.progressPct,
    message: job.message,
    partial: job.partial,
    errorCode: job.errorCode,
    timestamp: job.updatedAt.toISOString(),
  };
}

/**
 * Formats a `JobProgressEvent` as an SSE frame (`event: progress\ndata: ...\n\n`).
 */
export function formatSseProgressFrame(event: JobProgressEvent): string {
  return `event: progress\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Emits a job progress notification over Postgres `pg_notify`.
 */
export async function emitJobProgressNotification(
  queryable: Pick<pg.Pool, 'query'> | Pick<pg.Client, 'query'>,
  event: JobProgressEvent,
): Promise<void> {
  const payload = JSON.stringify(JobProgressEventSchema.parse(event));
  await queryable.query('SELECT pg_notify($1, $2)', [JOB_PROGRESS_CHANNEL, payload]);
}

export interface SubscribeJobProgressOptions {
  connectionString: string;
  db: AppDatabase;
  jobId: string;
  onEvent: (event: JobProgressEvent) => void | Promise<void>;
  onError?: (err: Error) => void;
  pollFallbackMs?: number;
  signal?: AbortSignal;
}

export interface JobProgressSubscription {
  initialEvent: JobProgressEvent;
  close: () => Promise<void>;
}

function eventFingerprint(event: JobProgressEvent): string {
  return `${event.status}|${event.stage}|${event.pct}|${event.message ?? ''}|${String(event.partial)}|${event.errorCode ?? ''}`;
}

/**
 * Subscribes to job progress events for `jobId` using Postgres `LISTEN`/`NOTIFY`
 * with a DB state polling fallback. Immediately emits the current persisted state
 * to the subscriber (supporting late subscribers and reconnects).
 *
 * Returns `null` if `jobId` does not exist.
 */
export async function subscribeJobProgressEvents(
  options: SubscribeJobProgressOptions,
): Promise<JobProgressSubscription | null> {
  const initialJob = await getJobById(options.db, options.jobId);
  if (!initialJob) {
    return null;
  }

  const initialEvent = jobRecordToProgressEvent(initialJob);
  let lastFingerprint = eventFingerprint(initialEvent);
  let closed = false;

  await options.onEvent(initialEvent);

  if (isTerminalJobStatus(initialEvent.status)) {
    return {
      initialEvent,
      close: async () => undefined,
    };
  }

  const client = new pg.Client({ connectionString: options.connectionString });
  await client.connect();
  await client.query(`LISTEN ${JOB_PROGRESS_CHANNEL}`);

  let pollTimer: ReturnType<typeof setInterval> | undefined;

  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    await client.query(`UNLISTEN ${JOB_PROGRESS_CHANNEL}`).catch(() => undefined);
    await client.end().catch(() => undefined);
  };

  const deliverIfNew = async (event: JobProgressEvent) => {
    if (closed || event.jobId !== options.jobId) {
      return;
    }
    const fp = eventFingerprint(event);
    if (fp === lastFingerprint) {
      return;
    }
    lastFingerprint = fp;
    await options.onEvent(event);
    if (isTerminalJobStatus(event.status)) {
      await close();
    }
  };

  client.on('notification', (msg) => {
    if (closed || msg.channel !== JOB_PROGRESS_CHANNEL || !msg.payload) {
      return;
    }
    try {
      const parsed = JobProgressEventSchema.safeParse(JSON.parse(msg.payload));
      if (parsed.success && parsed.data.jobId === options.jobId) {
        void deliverIfNew(parsed.data);
      }
    } catch {
      // Ignore malformed notification payloads
    }
  });

  client.on('error', (err) => {
    if (!closed) {
      options.onError?.(err);
    }
  });

  const pollMs = options.pollFallbackMs ?? 1500;
  if (pollMs > 0) {
    pollTimer = setInterval(() => {
      if (closed) {
        return;
      }
      void getJobById(options.db, options.jobId)
        .then((row) => {
          if (row) {
            return deliverIfNew(jobRecordToProgressEvent(row));
          }
          return undefined;
        })
        .catch((err) => {
          if (!closed) {
            options.onError?.(err instanceof Error ? err : new Error(String(err)));
          }
        });
    }, pollMs);
  }

  if (options.signal) {
    if (options.signal.aborted) {
      await close();
    } else {
      options.signal.addEventListener(
        'abort',
        () => {
          void close();
        },
        { once: true },
      );
    }
  }

  return {
    initialEvent,
    close,
  };
}
