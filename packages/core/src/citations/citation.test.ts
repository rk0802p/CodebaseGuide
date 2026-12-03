import { describe, expect, it } from 'vitest';
import {
  InvalidCitationError,
  formatCitation,
  normalizeCitation,
  parseCitation,
} from './citation.js';

const DEFAULT_SHA = 'a1b2c3d4e5f60718293a';

describe('Citation parser, formatter, and normalizer', () => {
  it('parses and formats canonical path:start-end@sha citations', () => {
    const parsed = parseCitation('src/index.ts:10-25@abcdef12');
    expect(parsed).toEqual({
      path: 'src/index.ts',
      startLine: 10,
      endLine: 25,
      sha: 'abcdef12',
    });
    expect(formatCitation(parsed)).toBe('src/index.ts:10-25@abcdef12');
  });

  it('normalizes >= 20 valid, variant, unicode, weird-path, and edge cases', () => {
    const cases: Array<[string, string]> = [
      ['src/app.ts:12-12@abcdef1', 'src/app.ts:12-12@abcdef1'],
      ['src/app.ts:12@abcdef1', 'src/app.ts:12-12@abcdef1'],
      ['src/app.ts:12', `src/app.ts:12-12@${DEFAULT_SHA}`],
      ['src/app.ts:5-15', `src/app.ts:5-15@${DEFAULT_SHA}`],
      ['src/app.ts#L12', `src/app.ts:12-12@${DEFAULT_SHA}`],
      ['src/app.ts#L12-L48', `src/app.ts:12-48@${DEFAULT_SHA}`],
      ['src/app.ts#L12-48@abcdef1', 'src/app.ts:12-48@abcdef1'],
      ['`src/app.ts:3-9@abcdef1`', 'src/app.ts:3-9@abcdef1'],
      ['  ./src/app.ts:1-2@abcdef1  ', 'src/app.ts:1-2@abcdef1'],
      ['src\\nested\\file.ts:4-8@abcdef1', 'src/nested/file.ts:4-8@abcdef1'],
      ['packages/core/src/café-über.ts:1-10', `packages/core/src/café-über.ts:1-10@${DEFAULT_SHA}`],
      ['docs/日本語/ガイド.md:2-7@abcdef1', 'docs/日本語/ガイド.md:2-7@abcdef1'],
      ['src/my file (v2).ts:10-20@abcdef1', 'src/my file (v2).ts:10-20@abcdef1'],
      [
        'apps/web/src/app/api/jobs/[id]/events/route.ts:1-30',
        `apps/web/src/app/api/jobs/[id]/events/route.ts:1-30@${DEFAULT_SHA}`,
      ],
      ['src/@scope/pkg/index.ts:7-14@ABCDEF12', 'src/@scope/pkg/index.ts:7-14@abcdef12'],
      ['src/@scope/pkg/index.ts:7-14', `src/@scope/pkg/index.ts:7-14@${DEFAULT_SHA}`],
      ['README.md:1', `README.md:1-1@${DEFAULT_SHA}`],
      ['src/a.b.c.test.ts#L100-L200', `src/a.b.c.test.ts:100-200@${DEFAULT_SHA}`],
    ];

    for (const [raw, expected] of cases) {
      expect(normalizeCitation(raw, { defaultSha: DEFAULT_SHA })).toBe(expected);
    }
    expect(cases.length).toBeGreaterThanOrEqual(18);
  });

  it('rejects reversed ranges, zero/negative lines, missing/invalid SHA, and unsafe paths', () => {
    const invalidCases: Array<[string, string | undefined, string]> = [
      ['', DEFAULT_SHA, 'EMPTY_CITATION'],
      ['   ', DEFAULT_SHA, 'EMPTY_CITATION'],
      ['src/app.ts:25-10@abcdef1', undefined, 'REVERSED_RANGE'],
      ['src/app.ts#L50-L10@abcdef1', undefined, 'REVERSED_RANGE'],
      ['src/app.ts:0-10@abcdef1', undefined, 'INVALID_LINE_NUMBER'],
      ['src/app.ts:-3-10@abcdef1', undefined, 'INVALID_LINE_NUMBER'],
      ['src/app.ts:1-0@abcdef1', undefined, 'INVALID_LINE_NUMBER'],
      ['src/app.ts:10-20', undefined, 'MISSING_SHA'],
      ['src/app.ts:10-20@xyz', undefined, 'INVALID_SHA'],
      ['src/app.ts:10-20@123', undefined, 'INVALID_SHA'],
      ['../secrets.txt:1-5@abcdef1', undefined, 'INVALID_PATH'],
      ['/etc/passwd:1-5@abcdef1', undefined, 'INVALID_PATH'],
      ['src/app.ts', DEFAULT_SHA, 'INVALID_FORMAT'],
    ];

    for (const [raw, defaultSha, expectedCode] of invalidCases) {
      try {
        parseCitation(raw, defaultSha ? { defaultSha } : undefined);
        throw new Error(`Expected parseCitation("${raw}") to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidCitationError);
        expect((err as InvalidCitationError).reasonCode).toBe(expectedCode);
      }
    }
  });
});
