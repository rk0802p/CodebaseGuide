import { describe, expect, it } from 'vitest';
import {
  auditSummaryMentions,
  buildRepoMentionIndex,
  checkSummaryMentions,
} from './mention-checker.js';

describe('mention checker', () => {
  const index = buildRepoMentionIndex({
    repoName: 'shop-api',
    filePaths: ['src/auth/login.ts', 'src/auth/password.ts', 'src/billing/tax.ts'],
    symbolNames: ['loginUser', 'verifyPassword', 'calculateSalesTax'],
    symbolQualifiedNames: ['AuthService.loginUser', 'TaxEngine.calculateSalesTax'],
    moduleNames: ['Authentication', 'Billing'],
  });

  it('catches fabricated symbols and passes real files, symbols, case variants, and qualified names', () => {
    const result = checkSummaryMentions(
      [
        'src/auth/login.ts',
        'loginUser',
        'loginuser',
        'AuthService.loginUser',
        './password.js',
        'Authentication',
        'fabricatedHelper',
        'src/does-not-exist.ts',
      ],
      index,
    );

    expect(result.passed).toBe(false);
    expect(result.valid).toEqual([
      'src/auth/login.ts',
      'loginUser',
      'loginuser',
      'AuthService.loginUser',
      './password.js',
      'Authentication',
    ]);
    expect(result.invalid).toEqual(['fabricatedHelper', 'src/does-not-exist.ts']);
  });

  it('computes passRate accurately across a batch of summaries', () => {
    const report = auditSummaryMentions(
      [
        { targetId: 'f1', mentions: ['src/auth/login.ts', 'loginUser'] },
        { targetId: 'f2', mentions: ['src/billing/tax.ts', 'calculateSalesTax'] },
        { targetId: 'f3', mentions: ['src/auth/password.ts', 'ghostFn'] },
      ],
      index,
    );

    expect(report.totalSummaries).toBe(3);
    expect(report.passingSummaries).toBe(2);
    expect(report.passRate).toBeCloseTo(2 / 3, 4);
    expect(report.invalidMentions).toEqual([{ targetId: 'f3', invalid: ['ghostFn'] }]);
  });
});
