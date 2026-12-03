import {
  JobNotFoundError,
  cancelJob,
  createDb,
  createJobQueue,
  formatSseProgressFrame,
  isTerminalJobStatus,
  loadConfig,
  subscribeJobProgressEvents,
} from 'core';
import { NextResponse } from 'next/server';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface JobEventsRouteDeps {
  connectionString?: string;
}

/**
 * Handles `GET /api/jobs/:id/events` SSE streaming using Postgres LISTEN/NOTIFY
 * with DB state fallback.
 */
export async function handleGetJobEvents(
  request: Request,
  jobId: string,
  deps?: JobEventsRouteDeps,
): Promise<Response> {
  if (!UUID_REGEX.test(jobId)) {
    return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  }

  const connectionString = deps?.connectionString ?? loadConfig().databaseUrl;
  const dbClient = createDb(connectionString);
  const encoder = new TextEncoder();

  let streamClosed = false;
  const subRef: { close?: () => Promise<void> } = {};

  const cleanup = async () => {
    if (streamClosed) {
      return;
    }
    streamClosed = true;
    await subRef.close?.().catch(() => undefined);
    await dbClient.close().catch(() => undefined);
  };

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  let pendingFrames: Uint8Array[] = [];

  const subscription = await subscribeJobProgressEvents({
    connectionString,
    db: dbClient.db,
    jobId,
    signal: request.signal,
    onEvent: (event) => {
      if (streamClosed) {
        return;
      }
      const chunk = encoder.encode(formatSseProgressFrame(event));
      if (controllerRef) {
        controllerRef.enqueue(chunk);
        if (isTerminalJobStatus(event.status)) {
          controllerRef.close();
          void cleanup();
        }
      } else {
        pendingFrames.push(chunk);
      }
    },
  });

  if (!subscription) {
    await dbClient.close().catch(() => undefined);
    return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  }

  subRef.close = subscription.close;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      for (const frame of pendingFrames) {
        controller.enqueue(frame);
      }
      pendingFrames = [];

      if (isTerminalJobStatus(subscription.initialEvent.status)) {
        controller.close();
        void cleanup();
      }
    },
    cancel() {
      void cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}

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
