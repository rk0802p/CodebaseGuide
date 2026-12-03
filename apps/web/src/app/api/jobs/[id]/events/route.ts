import {
  createDb,
  formatSseProgressFrame,
  isTerminalJobStatus,
  loadConfig,
  subscribeJobProgressEvents,
} from 'core';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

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

/**
 * Next.js App Router GET handler for `/api/jobs/[id]/events`.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return handleGetJobEvents(request, id);
}
