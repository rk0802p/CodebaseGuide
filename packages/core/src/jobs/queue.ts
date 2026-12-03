import { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { AppError } from '../errors.js';

export const INDEX_REPO_QUEUE = 'index-repo';

export const IndexRepoJobPayloadSchema = z.object({
  jobId: z.string().uuid(),
  repoId: z.string().uuid(),
  repoUrl: z.string().min(1),
  ref: z.string().min(1).optional(),
});
export type IndexRepoJobPayload = z.infer<typeof IndexRepoJobPayloadSchema>;

export interface JobQueueOptions {
  connectionString: string;
  schema?: string;
  supervise?: boolean;
  retryLimit?: number;
  retryDelay?: number;
  queueName?: string;
}

export interface JobQueueStopOptions {
  graceful?: boolean;
  timeout?: number;
}

export interface JobQueueClient {
  readonly boss: PgBoss;
  readonly queueName: string;
  readonly retryLimit: number;
  readonly retryDelay: number;
  start: () => Promise<void>;
  stop: (options?: JobQueueStopOptions) => Promise<void>;
  enqueueIndexRepo: (
    payload: IndexRepoJobPayload,
    sendOptions?: { retryLimit?: number; retryDelay?: number },
  ) => Promise<string>;
  cancelJobInQueue: (jobId: string) => Promise<void>;
}

/**
 * Creates a `pg-boss` queue client backed by PostgreSQL.
 *
 * @param options - Connection, schema, and retry configuration.
 * @returns A lifecycle-managed queue client.
 */
export function createJobQueue(options: JobQueueOptions): JobQueueClient {
  const queueName = options.queueName ?? INDEX_REPO_QUEUE;
  const retryLimit = options.retryLimit ?? 0;
  const retryDelay = options.retryDelay ?? 5;
  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema: options.schema ?? 'pgboss',
    supervise: options.supervise ?? true,
  });

  return {
    boss,
    queueName,
    retryLimit,
    retryDelay,
    start: async () => {
      await boss.start();
      await boss.createQueue(queueName, {
        retryLimit,
        retryDelay,
      });
    },
    stop: async (stopOptions) => {
      await boss.stop({
        graceful: stopOptions?.graceful ?? true,
        timeout: stopOptions?.timeout ?? 10_000,
      });
    },
    enqueueIndexRepo: async (payload, sendOptions) => {
      const parsed = IndexRepoJobPayloadSchema.parse(payload);
      const bossJobId = await boss.send(queueName, parsed, {
        id: parsed.jobId,
        retryLimit: sendOptions?.retryLimit ?? retryLimit,
        retryDelay: sendOptions?.retryDelay ?? retryDelay,
      });
      if (!bossJobId) {
        throw new AppError('QUEUE_ENQUEUE_FAILED', `Failed to enqueue job ${parsed.jobId}`);
      }
      return bossJobId;
    },
    cancelJobInQueue: async (jobId) => {
      await boss.cancel(queueName, jobId).catch(() => undefined);
    },
  };
}
