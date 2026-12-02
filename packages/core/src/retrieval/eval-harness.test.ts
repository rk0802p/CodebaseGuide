import { describe, expect, it } from 'vitest';
import {
  type EvalQuestion,
  checkEvalRegression,
  evaluateRetrieval,
  formatEvalTable,
} from './eval-harness.js';

describe('retrieval evaluation harness', () => {
  it('computes recall@5, recall@10, and MRR accurately with a stub retriever', async () => {
    const questions: EvalQuestion[] = [
      {
        id: 'q1',
        query: 'how does login work',
        expectedFiles: ['src/auth.ts'],
        expectedSymbols: ['loginUser'],
      },
      {
        id: 'q2',
        query: 'how are invoices taxed',
        expectedFiles: ['src/billing.ts'],
      },
      {
        id: 'q3',
        query: 'where is rate limiting',
        expectedFiles: ['src/rate-limit.ts'],
      },
    ];

    const stubRetriever = async (query: string) => {
      if (query.includes('login')) {
        // Rank 1 hit
        return [{ filePath: 'src/auth.ts', symbolName: 'loginUser', text: 'function loginUser()' }];
      }
      if (query.includes('taxed')) {
        // Rank 7 hit -> recall@5 = 0, recall@10 = 1, rr = 1/7
        return [
          { filePath: 'src/a.ts' },
          { filePath: 'src/b.ts' },
          { filePath: 'src/c.ts' },
          { filePath: 'src/d.ts' },
          { filePath: 'src/e.ts' },
          { filePath: 'src/f.ts' },
          { filePath: 'src/billing.ts' },
        ];
      }
      // Miss
      return [{ filePath: 'src/other.ts' }];
    };

    const report = await evaluateRetrieval({
      dataset: 'stub-repo',
      questions,
      retriever: stubRetriever,
    });

    expect(report.metrics.questionCount).toBe(3);
    expect(report.metrics.recallAt5).toBeCloseTo(1 / 3, 3);
    expect(report.metrics.recallAt10).toBeCloseTo(2 / 3, 3);
    expect(report.metrics.mrr).toBeCloseTo((1 + 1 / 7 + 0) / 3, 3);

    const table = formatEvalTable([report]);
    expect(table).toContain('stub-repo');
    expect(table).toContain('Recall@10');
  });

  it('detects regressions exceeding maxDrop threshold', () => {
    const baseline = { questionCount: 20, recallAt5: 0.75, recallAt10: 0.85, mrr: 0.65 };
    expect(
      checkEvalRegression(
        { questionCount: 20, recallAt5: 0.73, recallAt10: 0.83, mrr: 0.63 },
        baseline,
      ).passed,
    ).toBe(true);

    const regressed = checkEvalRegression(
      { questionCount: 20, recallAt5: 0.75, recallAt10: 0.8, mrr: 0.65 },
      baseline,
    );
    expect(regressed.passed).toBe(false);
    expect(regressed.reasons[0]).toContain('recall@10 regressed');
  });
});
