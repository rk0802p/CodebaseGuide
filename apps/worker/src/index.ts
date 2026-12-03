import { pathToFileURL } from 'node:url';
import {
  createDb,
  createJobQueue,
  createLogger,
  createStubStageHandlers,
  getGreeting,
  loadConfig,
  startWorkerConsumer,
} from 'core';

/**
 * Returns the worker startup banner used by smoke checks.
 *
 * @returns The startup banner produced using the core package.
 */
export function startWorker(): string {
  const message = `worker started (${getGreeting('worker')})`;
  process.stdout.write(`${message}\n`);
  return message;
}

export interface WorkerProcessHandle {
  shutdown: () => Promise<void>;
}

/**
 * Boots the `pg-boss` worker process with configured concurrency and graceful shutdown.
 *
 * @returns Handle whose `shutdown()` stops the queue gracefully and closes the DB pool.
 */
export async function bootWorkerProcess(): Promise<WorkerProcessHandle> {
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: 'codetour-worker' });
  const dbClient = createDb(config.databaseUrl);
  const queue = createJobQueue({
    connectionString: config.databaseUrl,
  });

  await queue.start();
  const consumer = await startWorkerConsumer({
    db: dbClient.db,
    queue,
    handlers: createStubStageHandlers(),
    concurrency: config.workerConcurrency,
    logger,
  });

  logger.info({ concurrency: config.workerConcurrency }, 'Worker started');

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info('Shutting down worker gracefully');
    await consumer.stop({ graceful: true, timeout: 15_000 });
    await dbClient.close();
    logger.info('Worker stopped cleanly');
  };

  process.once('SIGINT', () => {
    void shutdown().then(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().then(() => process.exit(0));
  });

  return { shutdown };
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  void bootWorkerProcess();
}
