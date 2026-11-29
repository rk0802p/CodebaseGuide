import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenAiCompatClient } from './openai-compat.js';
import { LlmError } from './types.js';

interface MockScenario {
  status: number;
  headers?: Record<string, string>;
  body: string;
  delayMs?: number;
}

describe('OpenAiCompatClient against local mock HTTP server', () => {
  let server: http.Server;
  let baseURL: string;
  let nextScenario: MockScenario = { status: 200, body: '{}' };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const scenario = nextScenario;
        const respond = () => {
          if (res.writableEnded) return;
          res.writeHead(scenario.status, {
            'Content-Type': 'application/json',
            ...scenario.headers,
          });
          res.end(scenario.body);
        };
        if (scenario.delayMs) {
          setTimeout(respond, scenario.delayMs);
        } else {
          respond();
        }
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseURL = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  const baseReq = {
    system: 'You are helpful.',
    messages: [{ role: 'user' as const, content: 'Hi' }],
    maxTokens: 100,
    temperature: 0,
  };

  it('parses a successful completion and token usage', async () => {
    nextScenario = {
      status: 200,
      body: JSON.stringify({
        model: 'test-model-v1',
        choices: [{ message: { content: 'Hello world' } }],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      }),
    };

    const client = new OpenAiCompatClient({
      provider: 'mock-provider',
      baseURL,
      apiKey: 'test-key',
      model: 'test-model',
    });

    const res = await client.chat(baseReq);
    expect(res).toEqual({
      text: 'Hello world',
      usage: { inputTokens: 12, outputTokens: 4 },
      provider: 'mock-provider',
      model: 'test-model-v1',
    });
  });

  it('maps HTTP 429 to rate_limit and parses Retry-After', async () => {
    nextScenario = {
      status: 429,
      headers: { 'Retry-After': '3' },
      body: 'rate limit exceeded',
    };

    const client = new OpenAiCompatClient({ provider: 'mock', baseURL, model: 'm' });
    try {
      await client.chat(baseReq);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(LlmError);
      const llmErr = err as LlmError;
      expect(llmErr.kind).toBe('rate_limit');
      expect(llmErr.statusCode).toBe(429);
      expect(llmErr.retryAfterMs).toBe(3000);
    }
  });

  it('maps HTTP 500 to server error', async () => {
    nextScenario = { status: 500, body: 'internal error' };
    const client = new OpenAiCompatClient({ provider: 'mock', baseURL, model: 'm' });
    await expect(client.chat(baseReq)).rejects.toMatchObject({
      kind: 'server',
      statusCode: 500,
    });
  });

  it('maps HTTP 401 to auth error', async () => {
    nextScenario = { status: 401, body: 'unauthorized' };
    const client = new OpenAiCompatClient({ provider: 'mock', baseURL, model: 'm' });
    await expect(client.chat(baseReq)).rejects.toMatchObject({
      kind: 'auth',
      statusCode: 401,
    });
  });

  it('maps malformed JSON to server error', async () => {
    nextScenario = { status: 200, body: 'not-valid-json{{{' };
    const client = new OpenAiCompatClient({ provider: 'mock', baseURL, model: 'm' });
    await expect(client.chat(baseReq)).rejects.toMatchObject({
      kind: 'server',
    });
  });

  it('aborts on timeout when the server hangs', async () => {
    nextScenario = {
      status: 200,
      delayMs: 500,
      body: JSON.stringify({ choices: [{ message: { content: 'late' } }] }),
    };
    const client = new OpenAiCompatClient({
      provider: 'mock',
      baseURL,
      model: 'm',
      timeoutMs: 50,
    });
    await expect(client.chat(baseReq)).rejects.toMatchObject({
      kind: 'timeout',
    });
  });
});
