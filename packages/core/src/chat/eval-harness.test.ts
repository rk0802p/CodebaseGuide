import { describe, expect, it } from 'vitest';
import { buildCitationVerificationCorpus } from '../citations/verifier.js';
import { evaluateChat, formatChatEvalTable } from './eval-harness.js';

const SHA = 'abcdef123456';

describe('Chat evaluation harness (Step 10.8)', () => {
  const corpus = buildCitationVerificationCorpus(SHA, [
    { path: 'src/auth.ts', lineCount: 50, symbols: [] },
    { path: 'src/routes.ts', lineCount: 80, symbols: [] },
  ]);

  it('computes citation validity, expected-file rate, and hallucinated-file rate', async () => {
    const report = await evaluateChat(
      {
        repo: 'demo',
        questions: [
          { id: 'q1', question: 'How does auth work?', expectedFiles: ['src/auth.ts'] },
          { id: 'q2', question: 'Where are routes?', expectedFiles: ['src/routes.ts'] },
        ],
      },
      corpus,
      async (q) => {
        if (q.includes('auth')) {
          return {
            claims: [
              {
                type: 'code',
                text: 'Auth is in src/auth.ts.',
                citations: [{ path: 'src/auth.ts', startLine: 1, endLine: 10, sha: SHA }],
              },
            ],
            removedClaimsCount: 0,
            fallbackUsed: false,
          };
        }
        return {
          claims: [
            {
              type: 'code',
              text: 'Hallucinated file.',
              citations: [{ path: 'src/fake.ts', startLine: 1, endLine: 5, sha: SHA }],
            },
          ],
          removedClaimsCount: 0,
          fallbackUsed: false,
        };
      },
    );

    expect(report.metrics.questionCount).toBe(2);
    expect(report.metrics.totalCitations).toBe(2);
    expect(report.metrics.citationValidityRate).toBe(0.5);
    expect(report.metrics.answerHasExpectedFileRate).toBe(0.5);
    expect(report.metrics.hallucinatedFileRate).toBe(0.5);

    const table = formatChatEvalTable(report);
    expect(table).toContain('Citation validity rate    : 50.0%');
    expect(table).toContain('Hallucinated-file rate    : 50.0%');
  });
});
