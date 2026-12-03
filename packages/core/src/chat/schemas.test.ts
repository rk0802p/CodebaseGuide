import { describe, expect, it } from 'vitest';
import { ChatAnswerSchema, RawLlmChatAnswerSchema, renderChatAnswer } from './schemas.js';

const SHA = 'abcdef123456';

describe('Claim-structured chat answer schema', () => {
  it('accepts cited code claims and conceptual claims explicitly marked type:"general"', () => {
    const valid = ChatAnswerSchema.parse({
      summary: 'Authentication uses JWT middleware.',
      claims: [
        {
          type: 'code',
          text: 'Requests are authenticated by verifyToken.',
          citations: [{ path: 'src/auth.ts', startLine: 10, endLine: 25, sha: SHA }],
        },
        {
          type: 'general',
          text: 'JWT tokens are typically passed in the Authorization header.',
          citations: [],
        },
      ],
    });

    expect(valid.claims).toHaveLength(2);
    const rendered = renderChatAnswer(valid);
    expect(rendered).toContain('`src/auth.ts:10-25@abcdef123456`');
    expect(rendered).toContain('JWT tokens are typically passed');
  });

  it('rejects uncited code claims in both ChatAnswerSchema and RawLlmChatAnswerSchema', () => {
    const uncitedCode = {
      claims: [
        {
          type: 'code',
          text: 'The server listens on port 3000.',
          citations: [],
        },
      ],
    };
    expect(() => ChatAnswerSchema.parse(uncitedCode)).toThrow();
    expect(() => RawLlmChatAnswerSchema.parse(uncitedCode)).toThrow();

    // Default type is 'code', so omitting type without citations must also fail
    const defaultCodeUncited = {
      claims: [
        {
          text: 'The server listens on port 3000.',
        },
      ],
    };
    expect(() => ChatAnswerSchema.parse(defaultCodeUncited)).toThrow();
    expect(() => RawLlmChatAnswerSchema.parse(defaultCodeUncited)).toThrow();
  });
});
