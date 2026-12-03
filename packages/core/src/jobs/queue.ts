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
  start: () => Promise<void>;
  stop: (options?: JobQueueStopOptions) => Promise<void>;
  enqueueIndexRepo: (payload: IndexRepoJobPayload) => Promise<string>;
}

/**
 * Creates a `pg-boss` queue client backed by PostgreSQL.
 *
 * @param options - Connection, schema, and retry configuration.
 * @returns A lifecycle-managed queue client.
 */
export function createJobQueue(options: JobQueueOptions): JobQueueClient {
  const queueName = options.queueName ?? INDEX_REPO_QUEUE;
  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema: options.schema ?? 'pgboss',
    supervise: options.supervise ?? true,
  });

  return {
    boss,
    queueName,
    start: async () => {
      await boss.start();
      await boss.createQueue(queueName, {
        retryLimit: options.retryLimit ?? 0,
        retryDelay: options.retryDelay ?? 5,
      });
    },
    stop: async (stopOptions) => {
      await boss.stop({
        graceful: stopOptions?.graceful ?? true,
        timeout: stopOptions?.timeout ?? 10_000,
      });
    },
    enqueueIndexRepo: async (payload) => {
      const parsed = IndexRepoJobPayloadSchema.parse(payload);
      const bossJobId = await boss.send(queueName, parsed);
      if (!bossJobId) {
        throw new AppError('QUEUE_ENQUEUE_FAILED', `Failed to enqueue job ${parsed.jobId}`);
      }
      return bossJobId;
    },
  };
}
