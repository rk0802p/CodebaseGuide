import { describe, expect, it } from 'vitest';
import {
  CitationSchema,
  ClaimSchema,
  DomainEdgeSchema,
  DomainSymbolSchema,
  ErrorCodeSchema,
  FlowSchema,
  TourStepSchema,
} from './schemas.js';

describe('domain zod schemas', () => {
  it('round-trips valid ErrorCode, Symbol, Edge, Citation, TourStep, Flow, and Claim', () => {
    expect(ErrorCodeSchema.parse('REPO_TOO_LARGE')).toBe('REPO_TOO_LARGE');

    const symbol = DomainSymbolSchema.parse({
      id: 'sym-1',
      fileId: 'file-1',
      name: 'loginUser',
      qualifiedName: 'auth.loginUser',
      kind: 'function',
      startLine: 10,
      endLine: 30,
      exported: true,
    });
    expect(symbol.name).toBe('loginUser');

    const edge = DomainEdgeSchema.parse({
      id: 'edge-1',
      repoId: 'repo-1',
      srcType: 'file',
      srcId: 'file-1',
      dstType: 'file',
      dstId: 'file-2',
      kind: 'imports',
      confidence: 1,
    });
    expect(edge.meta).toEqual({});

    const citation = CitationSchema.parse({
      path: 'src/auth/login.ts',
      startLine: 12,
      endLine: 25,
      sha: 'a1b2c3d',
      symbolName: 'loginUser',
    });
    expect(citation.sha).toBe('a1b2c3d');

    const step = TourStepSchema.parse({
      order: 1,
      filePath: 'src/auth/login.ts',
      title: 'Authentication Entry',
      whyItMatters: 'Handles user sign-in.',
      whatToNotice: ['Validates credentials', 'Issues session token'],
      keyLines: [citation],
      nextHint: 'Continue to session middleware.',
    });
    expect(step.order).toBe(1);

    const flow = FlowSchema.parse({
      id: 'flow-1',
      label: 'POST /login',
      entrypoint: citation,
      steps: [
        {
          order: 1,
          symbolName: 'loginUser',
          filePath: 'src/auth/login.ts',
          startLine: 12,
          endLine: 25,
          confidence: 0.95,
        },
      ],
      narration: 'Validates input and calls session service.',
      mermaidSequence: 'sequenceDiagram\n  Client->>Auth: POST /login',
    });
    expect(flow.approximate).toBe(false);

    const codeClaim = ClaimSchema.parse({
      type: 'code',
      text: 'loginUser verifies the password hash.',
      citations: [citation],
    });
    expect(codeClaim.citations).toHaveLength(1);

    const generalClaim = ClaimSchema.parse({
      type: 'general',
      text: 'Authentication uses stateless tokens.',
    });
    expect(generalClaim.citations).toEqual([]);
  });

  it('rejects invalid ranges, confidence, SHAs, and uncited code claims', () => {
    expect(() =>
      DomainSymbolSchema.parse({
        id: 's1',
        fileId: 'f1',
        name: 'bad',
        qualifiedName: 'bad',
        kind: 'function',
        startLine: 20,
        endLine: 10,
      }),
    ).toThrow(/startLine must be <= endLine/);

    expect(() =>
      CitationSchema.parse({
        path: 'src/a.ts',
        startLine: 5,
        endLine: 2,
        sha: 'not-a-sha',
      }),
    ).toThrow();

    expect(() =>
      ClaimSchema.parse({
        type: 'code',
        text: 'This function exists.',
        citations: [],
      }),
    ).toThrow(/Code claims must include at least one citation/);
  });
});
