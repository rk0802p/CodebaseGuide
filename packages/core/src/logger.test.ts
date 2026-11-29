import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createChildLogger, createLogger } from './logger.js';

function createMemoryStream(): { stream: Writable; lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('logger', () => {
  it('redacts sensitive fields at top-level and nested paths', () => {
    const { stream, lines } = createMemoryStream();
    const logger = createLogger({ level: 'info', destination: stream });

    logger.info(
      {
        apiKey: 'sk-top-secret',
        token: 'tok-123',
        authorization: 'Bearer abc',
        password: 'hunter2',
        nested: {
          apiKey: 'sk-nested',
          token: 'tok-nested',
        },
        headers: {
          authorization: 'Bearer header-tok',
        },
        safeField: 'visible',
      },
      'provider call',
    );

    const [entry] = lines();
    expect(entry).toBeDefined();
    expect(entry?.apiKey).toBe('[REDACTED]');
    expect(entry?.token).toBe('[REDACTED]');
    expect(entry?.authorization).toBe('[REDACTED]');
    expect(entry?.password).toBe('[REDACTED]');
    expect(entry?.nested).toEqual({
      apiKey: '[REDACTED]',
      token: '[REDACTED]',
    });
    expect(entry?.headers).toEqual({
      authorization: '[REDACTED]',
    });
    expect(entry?.safeField).toBe('visible');
  });

  it('creates a child logger carrying jobId and repoId', () => {
    const { stream, lines } = createMemoryStream();
    const root = createLogger({ level: 'info', name: 'worker', destination: stream });
    const child = createChildLogger(root, {
      jobId: 'job-42',
      repoId: 'repo-99',
      stage: 'parsing',
    });

    child.info('stage started');

    const [entry] = lines();
    expect(entry?.name).toBe('worker');
    expect(entry?.jobId).toBe('job-42');
    expect(entry?.repoId).toBe('repo-99');
    expect(entry?.stage).toBe('parsing');
    expect(entry?.msg).toBe('stage started');
  });
});
