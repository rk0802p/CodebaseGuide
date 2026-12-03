import { describe, expect, it, vi } from 'vitest';
import { handleGetJobEvents } from '../../../../../lib/jobs-handlers.js';

const mockClose = vi.fn(async () => undefined);
const mockDbClose = vi.fn(async () => undefined);

vi.mock('core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('core')>();
  return {
    ...actual,
    createDb: vi.fn(() => ({
      db: {},
      pool: {},
      close: mockDbClose,
    })),
    subscribeJobProgressEvents: vi.fn(async ({ jobId, onEvent }) => {
      if (jobId === '00000000-0000-4000-8000-000000000404') {
        return null;
      }
      const initialEvent = {
        jobId,
        status: 'done' as const,
        stage: 'done' as const,
        pct: 100,
        message: 'Indexing complete',
        partial: false,
        errorCode: null,
        timestamp: '2026-01-01T00:00:00.000Z',
      };
      await onEvent(initialEvent);
      return {
        initialEvent,
        close: mockClose,
      };
    }),
  };
});

describe('GET /api/jobs/:id/events', () => {
  it('returns 404 for invalid UUID or unknown job', async () => {
    const badIdRes = await handleGetJobEvents(
      new Request('http://localhost/api/jobs/not-a-uuid/events'),
      'not-a-uuid',
      { connectionString: 'postgresql://localhost/test' },
    );
    expect(badIdRes.status).toBe(404);

    const missingRes = await handleGetJobEvents(
      new Request('http://localhost/api/jobs/00000000-0000-4000-8000-000000000404/events'),
      '00000000-0000-4000-8000-000000000404',
      { connectionString: 'postgresql://localhost/test' },
    );
    expect(missingRes.status).toBe(404);
  });

  it('streams SSE progress frames with event-stream headers', async () => {
    const jobId = '11111111-1111-4111-8111-111111111111';
    const res = await handleGetJobEvents(
      new Request(`http://localhost/api/jobs/${jobId}/events`),
      jobId,
      { connectionString: 'postgresql://localhost/test' },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');

    const bodyText = await res.text();
    expect(bodyText).toContain('event: progress');
    expect(bodyText).toContain(`"jobId":"${jobId}"`);
    expect(bodyText).toContain('"pct":100');
  });
});
