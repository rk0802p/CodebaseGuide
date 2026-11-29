import { CitationSchema } from 'core';
import { describe, expect, it } from 'vitest';
import { GET } from './route.js';

describe('GET /api/health', () => {
  it('returns { ok: true } with status 200', async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body).toEqual({ ok: true });
    expect(
      CitationSchema.parse({ path: 'src/a.ts', startLine: 1, endLine: 2, sha: 'a1b2c3d' }).sha,
    ).toBe('a1b2c3d');
  });
});
