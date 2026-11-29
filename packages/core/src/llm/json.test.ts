import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeLlm } from './fake.js';
import { InvalidLlmOutputError, chatJson } from './json.js';

const OutputSchema = z.object({
  summary: z.string().min(1),
  count: z.number().int().positive(),
});

const baseReq = {
  system: 'Return JSON only.',
  messages: [{ role: 'user' as const, content: 'Summarize' }],
  maxTokens: 100,
  temperature: 0,
};

describe('chatJson structured output', () => {
  it('parses valid JSON on the first attempt', async () => {
    const fake = new FakeLlm({
      scripted: [{ kind: 'response', text: '{"summary":"Auth module","count":3}' }],
    });

    const result = await chatJson(fake, OutputSchema, baseReq);
    expect(result.data).toEqual({ summary: 'Auth module', count: 3 });
    expect(result.repaired).toBe(false);
    expect(fake.callCount).toBe(1);
  });

  it('tolerates surrounding prose and markdown fences', async () => {
    const fake = new FakeLlm({
      scripted: [
        {
          kind: 'response',
          text: 'Here is the JSON you requested:\n```json\n{"summary":"Wrapped","count":2}\n```\nHope this helps!',
        },
      ],
    });

    const result = await chatJson(fake, OutputSchema, baseReq);
    expect(result.data).toEqual({ summary: 'Wrapped', count: 2 });
    expect(fake.callCount).toBe(1);
  });

  it('performs one repair retry with validation error and succeeds on second try', async () => {
    const fake = new FakeLlm({
      scripted: [
        { kind: 'response', text: '{"summary":"Missing count"}' },
        { kind: 'response', text: '{"summary":"Fixed","count":5}' },
      ],
    });

    const result = await chatJson(fake, OutputSchema, baseReq);
    expect(result.data).toEqual({ summary: 'Fixed', count: 5 });
    expect(result.repaired).toBe(true);
    expect(fake.callCount).toBe(2);
    const secondPrompt = fake.calls[1]?.messages.at(-1)?.content ?? '';
    expect(secondPrompt).toContain('count');
  });

  it('throws InvalidLlmOutputError if both attempts fail', async () => {
    const fake = new FakeLlm({
      scripted: [
        { kind: 'response', text: 'not json' },
        { kind: 'response', text: 'still not json' },
      ],
    });

    await expect(chatJson(fake, OutputSchema, baseReq)).rejects.toBeInstanceOf(
      InvalidLlmOutputError,
    );
    expect(fake.callCount).toBe(2);
  });
});
