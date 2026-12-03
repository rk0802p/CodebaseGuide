import { describe, expect, it, vi } from 'vitest';
import { handlePostCancelJob } from '../../../../../lib/jobs-handlers.js';

const mockDbClose = vi.fn(async () => undefined);
const mockQueueStart = vi.fn(async () => undefined);
const mockQueueStop = vi.fn(async () => undefined);

vi.mock('core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('core')>();
  return {
    ...actual,
    createDb: vi.fn(() => ({
      db: {},
      pool: {},
      close: mockDbClose,
    })),
    createJobQueue: vi.fn(() => ({
      start: mockQueueStart,
      stop: mockQueueStop,
      cancelJobInQueue: vi.fn(async () => undefined),
    })),
    cancelJob: vi.fn(async (_db, jobId: string) => {
      if (jobId === '00000000-0000-4000-8000-000000000404') {
        throw new actual.JobNotFoundError(jobId);
      }
      if (jobId === '00000000-0000-4000-8000-000000000409') {
        return {
          alreadyTerminal: true,
          job: { id: jobId, status: 'done', stage: 'done', progressPct: 100 },
        };
      }
      return {
        alreadyTerminal: false,
        job: { id: jobId, status: 'cancelled', stage: 'parsing', progressPct: 20 },
      };
    }),
  };
});

describe('POST /api/jobs/:id/cancel', () => {
  it('returns 404 for invalid UUID or unknown job', async () => {
    const badRes = await handlePostCancelJob('not-a-uuid', {
      connectionString: 'postgresql://localhost/test',
    });
    expect(badRes.status).toBe(404);

    const missingRes = await handlePostCancelJob('00000000-0000-4000-8000-000000000404', {
      connectionString: 'postgresql://localhost/test',
    });
    expect(missingRes.status).toBe(404);
  });

  it('returns 409 when job is already done/failed and 200 when cancelled', async () => {
    const doneRes = await handlePostCancelJob('00000000-0000-4000-8000-000000000409', {
      connectionString: 'postgresql://localhost/test',
    });
    expect(doneRes.status).toBe(409);

    const cancelRes = await handlePostCancelJob('11111111-1111-4111-8111-111111111111', {
      connectionString: 'postgresql://localhost/test',
    });
    expect(cancelRes.status).toBe(200);
    const body = (await cancelRes.json()) as { job: { status: string } };
    expect(body.job.status).toBe('cancelled');
  });
});
