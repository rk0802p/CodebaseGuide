import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlm } from './fake.js';
import { OpenAiCompatClient } from './openai-compat.js';
import type { Clock } from './rate-limiter.js';
import { RetryingLlmClient } from './retry.js';
import { LlmError } from './types.js';

function createRecordingClock(): Clock & { sleeps: number[] } {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

const baseReq = {
  system: 'sys',
  messages: [{ role: 'user' as const, content: 'hi' }],
  maxTokens: 32,
  temperature: 0,
};

describe('RetryingLlmClient', () => {
  let server: http.Server;
  let baseURL: string;
  let handler: (attempt: number) => {
    status: number;
    headers?: Record<string, string>;
    body: string;
  };
  let requestCount = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      requestCount += 1;
      const out = handler(requestCount);
      res.writeHead(out.status, { 'Content-Type': 'application/json', ...out.headers });
      res.end(out.body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    baseURL = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('retries on 429 and 500 against mock server and honors Retry-After', async () => {
    requestCount = 0;
    handler = (attempt) => {
      if (attempt === 1) {
        return { status: 429, headers: { 'Retry-After': '2' }, body: 'slow down' };
      }
      if (attempt === 2) {
        return { status: 500, body: 'server hiccup' };
      }
      return {
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
      };
    };

    const clock = createRecordingClock();
    const raw = new OpenAiCompatClient({ provider: 'mock', baseURL, model: 'm' });
    const retrying = new RetryingLlmClient(raw, {
      maxAttempts: 3,
      baseDelayMs: 100,
      jitterFactor: 0,
      clock,
    });

    const res = await retrying.chat(baseReq);
    expect(res.text).toBe('ok');
    expect(requestCount).toBe(3);
    // Attempt 1 honored Retry-After: 2 -> 2000ms; attempt 2 used baseDelay * 2^(2-1) = 200ms
    expect(clock.sleeps).toEqual([2000, 200]);
  });

  it('stops immediately on 401 auth and 400 bad_request without retrying', async () => {
    for (const status of [401, 400]) {
      requestCount = 0;
      handler = () => ({ status, body: 'nope' });
      const clock = createRecordingClock();
      const raw = new OpenAiCompatClient({ provider: 'mock', baseURL, model: 'm' });
      const retrying = new RetryingLlmClient(raw, { maxAttempts: 4, clock });

      await expect(retrying.chat(baseReq)).rejects.toBeInstanceOf(LlmError);
      expect(requestCount).toBe(1);
      expect(clock.sleeps).toHaveLength(0);
    }
  });

  it('enforces maxAttempts when failures persist', async () => {
    const fake = new FakeLlm({
      scripted: [
        { kind: 'error', error: new LlmError({ kind: 'timeout', message: 't1' }) },
        { kind: 'error', error: new LlmError({ kind: 'timeout', message: 't2' }) },
        { kind: 'response', text: 'never reached' },
      ],
    });
    const clock = createRecordingClock();
    const retrying = new RetryingLlmClient(fake, {
      maxAttempts: 2,
      baseDelayMs: 50,
      jitterFactor: 0,
      clock,
    });

    await expect(retrying.chat(baseReq)).rejects.toMatchObject({ kind: 'timeout' });
    expect(fake.callCount).toBe(2);
    expect(clock.sleeps).toEqual([50]);
  });
});
