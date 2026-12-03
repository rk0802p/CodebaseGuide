import type { Citation } from '../domain/schemas.js';
import { normalizeCitationPath } from './citation.js';

export const DEFAULT_MAX_CITATION_RANGE_LINES = 200;

export type CitationVerificationFailureCode =
  | 'SHA_MISMATCH'
  | 'FILE_NOT_FOUND'
  | 'RANGE_OUT_OF_BOUNDS'
  | 'RANGE_TOO_LARGE'
  | 'SYMBOL_NOT_IN_RANGE';

export interface VerifiedSymbolEntry {
  readonly name: string;
  readonly qualifiedName: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface VerifiedFileEntry {
  readonly path: string;
  readonly lineCount: number;
  readonly symbols?: readonly VerifiedSymbolEntry[];
}

export interface CitationVerificationCorpus {
  readonly pinnedSha: string;
  readonly filesByPath: ReadonlyMap<string, VerifiedFileEntry>;
}

export interface VerifyCitationOptions {
  /** Maximum allowed line span (`endLine - startLine + 1`). Defaults to `200`. */
  maxRangeLines?: number;
}

export type CitationVerificationResult =
  | { readonly valid: true; readonly citation: Citation }
  | {
      readonly valid: false;
      readonly reasonCode: CitationVerificationFailureCode;
      readonly reason: string;
      readonly citation: Citation;
    };

/**
 * Builds a `CitationVerificationCorpus` indexed by normalized file path.
 */
export function buildCitationVerificationCorpus(
  pinnedSha: string,
  files: readonly VerifiedFileEntry[],
): CitationVerificationCorpus {
  const filesByPath = new Map<string, VerifiedFileEntry>();
  for (const file of files) {
    filesByPath.set(normalizeCitationPath(file.path), file);
  }
  return {
    pinnedSha: pinnedSha.toLowerCase(),
    filesByPath,
  };
}

/**
 * Verifies a single `Citation` purely against the indexed file/symbol store
 * at the repo's pinned SHA (zero LLM or network calls).
 */
export function verifyCitation(
  citation: Citation,
  corpus: CitationVerificationCorpus,
  options?: VerifyCitationOptions,
): CitationVerificationResult {
  const maxRangeLines = options?.maxRangeLines ?? DEFAULT_MAX_CITATION_RANGE_LINES;

  const citedSha = citation.sha.toLowerCase();
  const pinnedSha = corpus.pinnedSha.toLowerCase();
  if (citedSha.length < 7 || !pinnedSha.startsWith(citedSha)) {
    return {
      valid: false,
      reasonCode: 'SHA_MISMATCH',
      reason: `Citation SHA ${citation.sha} does not match pinned SHA ${corpus.pinnedSha}`,
      citation,
    };
  }

  let cleanPath: string;
  try {
    cleanPath = normalizeCitationPath(citation.path);
  } catch {
    return {
      valid: false,
      reasonCode: 'FILE_NOT_FOUND',
      reason: `Invalid or missing file path: ${citation.path}`,
      citation,
    };
  }

  const file = corpus.filesByPath.get(cleanPath);
  if (!file) {
    return {
      valid: false,
      reasonCode: 'FILE_NOT_FOUND',
      reason: `File not found at pinned SHA ${corpus.pinnedSha}: ${cleanPath}`,
      citation,
    };
  }

  if (
    citation.startLine < 1 ||
    citation.startLine > citation.endLine ||
    citation.endLine > file.lineCount
  ) {
    return {
      valid: false,
      reasonCode: 'RANGE_OUT_OF_BOUNDS',
      reason: `Line range ${citation.startLine}-${citation.endLine} is outside ${cleanPath} (1-${file.lineCount})`,
      citation,
    };
  }

  const span = citation.endLine - citation.startLine + 1;
  if (span > maxRangeLines) {
    return {
      valid: false,
      reasonCode: 'RANGE_TOO_LARGE',
      reason: `Citation range (${span} lines) exceeds maximum allowed (${maxRangeLines} lines)`,
      citation,
    };
  }

  if (citation.symbolName !== undefined) {
    const fileSymbols = file.symbols ?? [];
    const target = citation.symbolName;
    const overlaps = fileSymbols.some(
      (sym) =>
        (sym.name === target || sym.qualifiedName === target) &&
        sym.startLine <= citation.endLine &&
        sym.endLine >= citation.startLine,
    );
    if (!overlaps) {
      return {
        valid: false,
        reasonCode: 'SYMBOL_NOT_IN_RANGE',
        reason: `Symbol "${target}" does not overlap lines ${citation.startLine}-${citation.endLine} in ${cleanPath}`,
        citation,
      };
    }
  }

  return { valid: true, citation };
}

/**
 * Verifies a batch of citations and partitions them into valid and invalid results.
 */
export function verifyCitations(
  citations: readonly Citation[],
  corpus: CitationVerificationCorpus,
  options?: VerifyCitationOptions,
): {
  valid: Citation[];
  invalid: Array<Extract<CitationVerificationResult, { valid: false }>>;
} {
  const valid: Citation[] = [];
  const invalid: Array<Extract<CitationVerificationResult, { valid: false }>> = [];

  for (const citation of citations) {
    const res = verifyCitation(citation, corpus, options);
    if (res.valid) {
      valid.push(res.citation);
    } else {
      invalid.push(res);
    }
  }

  return { valid, invalid };
}
