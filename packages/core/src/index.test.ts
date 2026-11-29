import { describe, expect, it } from 'vitest';
import { getGreeting } from './index.js';

describe('core smoke test', () => {
  it('returns the expected greeting', () => {
    expect(getGreeting()).toBe('Hello from CodeTour');
    expect(getGreeting('worker')).toBe('Hello from worker');
  });
});
