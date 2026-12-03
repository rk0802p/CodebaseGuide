import { FakeEmbedder, FakeLlm } from 'core';
import { describe, expect, it, vi } from 'vitest';
import {
  IpRateLimiter,
  MAX_CHAT_QUESTION_CHARS,
  handlePostRepoChat,
} from '../../../../../lib/chat-handlers.js';

vi.mock('core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('core')>();
  return {
    ...actual,
    createDb: vi.fn(() => ({
      db: {},
      pool: {},
      close: vi.fn(async () => undefined),
    })),
    answerRepoQuestion: vi.fn(async () => ({
      answer: {
        summary: 'Verified answer',
        claims: [
          {
            type: 'code',
            text: 'Token is checked in auth.ts.',
            citations: [{ path: 'src/auth.ts', startLine: 1, endLine: 5, sha: 'abcdef1' }],
          },
        ],
        notFound: false,
        removedClaimsCount: 0,
        fallbackUsed: false,
      },
      effectiveQuery: 'How does auth work?',
      retrievalCount: 1,
      llmCalled: true,
      retrievedBlocks: [{ path: 'src/auth.ts', startLine: 1, endLine: 5, content: 'fn()' }],
    })),
  };
});

describe('POST /api/repos/:id/chat', () => {
  const repoId = '11111111-1111-4111-8111-111111111111';

  it('returns 404 for invalid UUID or unknown repo', async () => {
    const badRes = await handlePostRepoChat(
      new Request('http://localhost/api/repos/bad/chat', {
        method: 'POST',
        body: JSON.stringify({ question: 'hi' }),
      }),
      'bad',
      { connectionString: 'postgresql://localhost/test' },
    );
    expect(badRes.status).toBe(404);

    const missingRes = await handlePostRepoChat(
      new Request(`http://localhost/api/repos/${repoId}/chat`, {
        method: 'POST',
        body: JSON.stringify({ question: 'hi' }),
      }),
      repoId,
      {
        connectionString: 'postgresql://localhost/test',
        rateLimiter: new IpRateLimiter(),
        checkRepoExists: async () => false,
      },
    );
    expect(missingRes.status).toBe(404);
  });

  it('rejects oversized input with 400 and enforces per-IP rate limit with 429 + Retry-After', async () => {
    const limiter = new IpRateLimiter({ maxRequests: 1, windowMs: 60_000 });

    const oversized = await handlePostRepoChat(
      new Request(`http://localhost/api/repos/${repoId}/chat`, {
        method: 'POST',
        headers: { 'x-forwarded-for': '10.0.0.1' },
        body: JSON.stringify({ question: 'x'.repeat(MAX_CHAT_QUESTION_CHARS + 1) }),
      }),
      repoId,
      {
        connectionString: 'postgresql://localhost/test',
        rateLimiter: limiter,
        checkRepoExists: async () => true,
        embedder: new FakeEmbedder(768),
        llm: new FakeLlm(),
      },
    );
    expect(oversized.status).toBe(400);

    const rateLimited = await handlePostRepoChat(
      new Request(`http://localhost/api/repos/${repoId}/chat`, {
        method: 'POST',
        headers: { 'x-forwarded-for': '10.0.0.1' },
        body: JSON.stringify({ question: 'Valid question' }),
      }),
      repoId,
      {
        connectionString: 'postgresql://localhost/test',
        rateLimiter: limiter,
        checkRepoExists: async () => true,
        embedder: new FakeEmbedder(768),
        llm: new FakeLlm(),
      },
    );
    expect(rateLimited.status).toBe(429);
    expect(Number(rateLimited.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('streams ordered retrieval, claims, and done SSE events', async () => {
    const res = await handlePostRepoChat(
      new Request(`http://localhost/api/repos/${repoId}/chat`, {
        method: 'POST',
        body: JSON.stringify({ question: 'How does auth work?' }),
      }),
      repoId,
      {
        connectionString: 'postgresql://localhost/test',
        rateLimiter: new IpRateLimiter({ maxRequests: 10, windowMs: 60_000 }),
        checkRepoExists: async () => true,
        embedder: new FakeEmbedder(768),
        llm: new FakeLlm(),
      },
    );

    expect(res.status).toBe(200);
    const body = await res.text();
    const retrievalIdx = body.indexOf('event: retrieval');
    const claimsIdx = body.indexOf('event: claims');
    const doneIdx = body.indexOf('event: done');

    expect(retrievalIdx).toBeGreaterThanOrEqual(0);
    expect(claimsIdx).toBeGreaterThan(retrievalIdx);
    expect(doneIdx).toBeGreaterThan(claimsIdx);
  });
});
