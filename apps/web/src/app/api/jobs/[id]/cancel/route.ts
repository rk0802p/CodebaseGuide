import { JobNotFoundError, cancelJob, createDb, createJobQueue, loadConfig } from 'core';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CancelJobRouteDeps {
  connectionString?: string;
  cloneRootDir?: string;
}

/**
 * Handles `POST /api/jobs/:id/cancel` by cancelling the DB job,
 * cancelling the `pg-boss` job if queued/active, and cleaning `.clones/`.
 */
export async function handlePostCancelJob(
  jobId: string,
  deps?: CancelJobRouteDeps,
): Promise<Response> {
  if (!UUID_REGEX.test(jobId)) {
    return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  }

  const connectionString = deps?.connectionString ?? loadConfig().databaseUrl;
  const dbClient = createDb(connectionString);
  const queue = createJobQueue({ connectionString, supervise: false });

  try {
    await queue.start();
    const result = await cancelJob(dbClient.db, jobId, {
      queue,
      notifyPool: dbClient.pool,
      ...(deps?.cloneRootDir !== undefined ? { cloneRootDir: deps.cloneRootDir } : {}),
    });

    if (result.alreadyTerminal && result.job.status !== 'cancelled') {
      return NextResponse.json(
        { error: `Job is already in terminal state: ${result.job.status}`, job: result.job },
        { status: 409 },
      );
    }

    return NextResponse.json({ job: result.job }, { status: 200 });
  } catch (err) {
    if (err instanceof JobNotFoundError) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }
    throw err;
  } finally {
    await queue.stop({ graceful: false, timeout: 2000 }).catch(() => undefined);
    await dbClient.close().catch(() => undefined);
  }
}

/**
 * Next.js App Router POST handler for `/api/jobs/[id]/cancel`.
 */
export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return handlePostCancelJob(id);
}
