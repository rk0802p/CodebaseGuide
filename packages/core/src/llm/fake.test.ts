import { describe, expect, it } from 'vitest';
import { FakeEmbedder, FakeLlm } from './fake.js';
import { LlmError } from './types.js';

describe('FakeLlm and FakeEmbedder', () => {
  it('returns deterministic hash-keyed outputs for identical inputs', async () => {
    const a = new FakeLlm();
    const b = new FakeLlm();
    const req = {
      system: 'sys',
      messages: [{ role: 'user' as const, content: 'explain login' }],
      maxTokens: 100,
      temperature: 0,
    };

    const res1 = await a.chat(req);
    const res2 = await b.chat(req);
    expect(res1.text).toBe(res2.text);
    expect(res1.text).toMatch(/^fake-response:[0-9a-f]{12}$/);

    const diff = await a.chat({
      ...req,
      messages: [{ role: 'user', content: 'explain logout' }],
    });
    expect(diff.text).not.toBe(res1.text);
  });

  it('supports scripted failure and recovery sequences', async () => {
    const fake = new FakeLlm({
      scripted: [
        { kind: 'error', error: new LlmError({ kind: 'rate_limit', message: '429' }) },
        { kind: 'response', text: 'recovered' },
      ],
    });

    const req = {
      system: 's',
      messages: [{ role: 'user' as const, content: 'hi' }],
      maxTokens: 50,
      temperature: 0,
    };

    await expect(fake.chat(req)).rejects.toMatchObject({ kind: 'rate_limit' });
    const ok = await fake.chat(req);
    expect(ok.text).toBe('recovered');
    expect(fake.callCount).toBe(2);
  });

  it('produces deterministic unit-normalized vectors in FakeEmbedder', async () => {
    const embedder = new FakeEmbedder(16);
    const [v1, v2] = await embedder.embed(['hello', 'world']);
    const [v1Again] = await embedder.embed(['hello']);

    expect(v1).toHaveLength(16);
    expect(v1).toEqual(v1Again);
    expect(v1).not.toEqual(v2);

    const magnitude = Math.sqrt((v1 ?? []).reduce((sum, x) => sum + x * x, 0));
    expect(magnitude).toBeCloseTo(1, 5);
  });
});
