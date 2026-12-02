import { describe, expect, it } from 'vitest';
import { parseFilesBatch } from './orchestrator.js';
import type { ParseFileOptions } from './registry.js';
import { parseFile } from './registry.js';

describe('parse orchestrator', () => {
  it('enforces per-file timeout, isolates failures, and handles pathological nesting', async () => {
    const deeplyNested = `${'('.repeat(250)}1${')'.repeat(250)}`;
    const files = [
      { path: 'z-good.ts', language: 'ts', source: 'export function ok() { return 1; }' },
      { path: 'm-slow.ts', language: 'ts', source: 'export const slow = 1;' },
      { path: 'a-throw.ts', language: 'ts', source: 'export const bad = 2;' },
      { path: 'b-nested.ts', language: 'ts', source: `export const deep = ${deeplyNested};` },
    ];

    const summary = await parseFilesBatch({
      files,
      concurrency: 2,
      timeoutMs: 40,
      parseFileFn: async (opts: ParseFileOptions) => {
        if (opts.filePath === 'm-slow.ts') {
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        if (opts.filePath === 'a-throw.ts') {
          throw new Error('Simulated parser crash');
        }
        return parseFile(opts);
      },
    });

    expect(summary.counts.total).toBe(4);
    expect(summary.counts.ok).toBe(2);
    expect(summary.counts.failed).toBe(2);

    // Output sorted deterministically by path regardless of completion order
    expect(summary.outcomes.map((o) => o.path)).toEqual([
      'a-throw.ts',
      'b-nested.ts',
      'm-slow.ts',
      'z-good.ts',
    ]);

    expect(summary.outcomes[0]).toMatchObject({
      path: 'a-throw.ts',
      parseStatus: 'failed',
      parseError: 'Simulated parser crash',
    });
    expect(summary.outcomes[2]).toMatchObject({
      path: 'm-slow.ts',
      parseStatus: 'failed',
      parseError: 'Parse timed out after 40ms',
    });
    expect(summary.outcomes[3]?.parseStatus).toBe('ok');
  });

  it('respects concurrency limit and produces deterministic order', async () => {
    let active = 0;
    let maxObserved = 0;

    const files = Array.from({ length: 8 }, (_, idx) => ({
      path: `file-${7 - idx}.ts`,
      language: 'ts',
      source: `export const v${idx} = ${idx};`,
    }));

    const summary = await parseFilesBatch({
      files,
      concurrency: 3,
      timeoutMs: 1_000,
      parseFileFn: async (opts) => {
        active += 1;
        maxObserved = Math.max(maxObserved, active);
        await new Promise((resolve) =>
          setTimeout(resolve, opts.filePath.endsWith('0.ts') ? 25 : 5),
        );
        active -= 1;
        return parseFile(opts);
      },
    });

    expect(maxObserved).toBeLessThanOrEqual(3);
    expect(maxObserved).toBeGreaterThanOrEqual(2);
    expect(summary.outcomes.map((o) => o.path)).toEqual([
      'file-0.ts',
      'file-1.ts',
      'file-2.ts',
      'file-3.ts',
      'file-4.ts',
      'file-5.ts',
      'file-6.ts',
      'file-7.ts',
    ]);
  });
});
