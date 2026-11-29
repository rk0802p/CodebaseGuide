import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkProviders, formatHealthCheckReport } from './health-check.js';
import type { ProviderEntry } from './registry.js';

describe('provider health-check CLI logic', () => {
  let server: http.Server;
  let baseURL: string;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'OK' } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }),
      );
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

  it('reports ok, not_configured, and never leaks API keys in output', async () => {
    const secretKey = 'nvapi-super-secret-value-12345';
    const entries: ProviderEntry[] = [
      {
        name: 'nvidia',
        baseURL,
        keyEnvVar: 'NVIDIA_API_KEY',
        model: 'test-model',
        pools: ['bulk'],
        rpm: 40,
        maxContext: 32_000,
        jsonMode: false,
        privacy: 'hosted-free',
      },
      {
        name: 'groq',
        baseURL,
        keyEnvVar: 'GROQ_API_KEY',
        model: 'groq-model',
        pools: ['bulk'],
        rpm: 30,
        maxContext: 8_000,
        jsonMode: true,
        privacy: 'hosted-free',
      },
    ];

    const results = await checkProviders({
      entries,
      env: { NVIDIA_API_KEY: secretKey },
    });

    expect(results[0]?.status).toBe('ok');
    expect(results[0]?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(results[1]?.status).toBe('not_configured');
    expect(results[1]?.missingKeyEnvVar).toBe('GROQ_API_KEY');

    const report = formatHealthCheckReport(results);
    expect(report).toContain('[OK]');
    expect(report).toContain('not configured (missing GROQ_API_KEY)');
    expect(report).not.toContain(secretKey);
  });
});
