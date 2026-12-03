import { describe, expect, it } from 'vitest';
import { buildCitationVerificationCorpus, verifyCitation, verifyCitations } from './verifier.js';

const PINNED_SHA = 'deadbeef1234567890abcdef1234567890abcdef';

const CORPUS = buildCitationVerificationCorpus(PINNED_SHA, [
  {
    path: 'src/auth.ts',
    lineCount: 120,
    symbols: [
      {
        name: 'verifyToken',
        qualifiedName: 'verifyToken',
        startLine: 10,
        endLine: 35,
      },
      {
        name: 'AuthService',
        qualifiedName: 'AuthService',
        startLine: 40,
        endLine: 110,
      },
    ],
  },
  {
    path: 'src/large.ts',
    lineCount: 500,
    symbols: [],
  },
]);

describe('Citation verifier (pure code)', () => {
  it('accepts valid citations including boundary lines and overlapping symbol ranges', () => {
    const boundaryRes = verifyCitation(
      { path: 'src/auth.ts', startLine: 1, endLine: 120, sha: PINNED_SHA },
      CORPUS,
    );
    expect(boundaryRes.valid).toBe(true);

    const shortShaRes = verifyCitation(
      {
        path: 'src/auth.ts',
        startLine: 15,
        endLine: 25,
        sha: PINNED_SHA.slice(0, 7),
        symbolName: 'verifyToken',
      },
      CORPUS,
    );
    expect(shortShaRes.valid).toBe(true);
  });

  it('returns distinct reason codes for each failure type', () => {
    const shaMismatch = verifyCitation(
      { path: 'src/auth.ts', startLine: 1, endLine: 10, sha: '1111111' },
      CORPUS,
    );
    expect(shaMismatch.valid).toBe(false);
    if (!shaMismatch.valid) expect(shaMismatch.reasonCode).toBe('SHA_MISMATCH');

    const deletedFile = verifyCitation(
      { path: 'src/deleted.ts', startLine: 1, endLine: 10, sha: PINNED_SHA },
      CORPUS,
    );
    expect(deletedFile.valid).toBe(false);
    if (!deletedFile.valid) expect(deletedFile.reasonCode).toBe('FILE_NOT_FOUND');

    const outOfBounds = verifyCitation(
      { path: 'src/auth.ts', startLine: 100, endLine: 121, sha: PINNED_SHA },
      CORPUS,
    );
    expect(outOfBounds.valid).toBe(false);
    if (!outOfBounds.valid) expect(outOfBounds.reasonCode).toBe('RANGE_OUT_OF_BOUNDS');

    const tooLarge = verifyCitation(
      { path: 'src/large.ts', startLine: 1, endLine: 250, sha: PINNED_SHA },
      CORPUS,
      { maxRangeLines: 200 },
    );
    expect(tooLarge.valid).toBe(false);
    if (!tooLarge.valid) expect(tooLarge.reasonCode).toBe('RANGE_TOO_LARGE');

    const wrongSymbol = verifyCitation(
      {
        path: 'src/auth.ts',
        startLine: 50,
        endLine: 60,
        sha: PINNED_SHA,
        symbolName: 'verifyToken',
      },
      CORPUS,
    );
    expect(wrongSymbol.valid).toBe(false);
    if (!wrongSymbol.valid) expect(wrongSymbol.reasonCode).toBe('SYMBOL_NOT_IN_RANGE');
  });

  it('partitions valid and invalid citations via verifyCitations', () => {
    const result = verifyCitations(
      [
        { path: 'src/auth.ts', startLine: 10, endLine: 20, sha: PINNED_SHA },
        { path: 'src/missing.ts', startLine: 1, endLine: 5, sha: PINNED_SHA },
      ],
      CORPUS,
    );
    expect(result.valid).toHaveLength(1);
    expect(result.invalid).toHaveLength(1);
    expect(result.invalid[0]?.reasonCode).toBe('FILE_NOT_FOUND');
  });
});
