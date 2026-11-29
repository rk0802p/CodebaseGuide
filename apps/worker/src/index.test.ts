import { describe, expect, it } from 'vitest';
import { startWorker } from './index.js';

describe('worker smoke test', () => {
  it('imports core and starts cleanly', () => {
    expect(startWorker()).toContain('worker started');
  });
});
