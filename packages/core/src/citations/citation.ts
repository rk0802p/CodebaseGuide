import { type Citation, CitationSchema } from '../domain/schemas.js';
import { AppError } from '../errors.js';

export type CitationParseErrorCode =
  | 'EMPTY_CITATION'
  | 'INVALID_FORMAT'
  | 'INVALID_PATH'
  | 'INVALID_LINE_NUMBER'
  | 'REVERSED_RANGE'
  | 'MISSING_SHA'
  | 'INVALID_SHA';

/**
 * Thrown when a citation string cannot be parsed or normalized into `path:start-end@sha`.
 */
export class InvalidCitationError extends AppError {
  public readonly reasonCode: CitationParseErrorCode;
  public readonly raw: string;

  public constructor(reasonCode: CitationParseErrorCode, raw: string, message: string) {
    super('INVALID_CITATION', message);
    this.reasonCode = reasonCode;
    this.raw = raw;
  }
}

export interface ParseCitationOptions {
  /** Fallback SHA used when the raw citation omits `@sha`. */
  defaultSha?: string;
}

const SHA_REGEX = /^[0-9a-f]{7,40}$/i;

/**
 * Normalizes a citation file path (forward slashes, trims leading `./`).
 */
export function normalizeCitationPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\0') ||
    normalized.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new InvalidCitationError('INVALID_PATH', rawPath, `Invalid citation path: "${rawPath}"`);
  }
  return normalized;
}

/**
 * Parses a citation string in canonical `path:start-end@sha` form or tolerated LLM variants
 * (`path:12`, `path:12-20`, `path#L12`, `path#L12-L48`, `path#L12-48@sha`, etc.).
 *
 * @param raw - Raw citation string.
 * @param options - Optional `defaultSha` when `@sha` is omitted.
 * @returns Validated `Citation` object.
 * @throws {InvalidCitationError} On malformed syntax, invalid path/lines, reversed range, or missing/invalid SHA.
 */
export function parseCitation(raw: string, options?: ParseCitationOptions): Citation {
  const trimmed = raw
    .trim()
    .replace(/^`+|`+$/g, '')
    .trim();
  if (trimmed.length === 0) {
    throw new InvalidCitationError('EMPTY_CITATION', raw, 'Citation string is empty');
  }

  let body = trimmed;
  let sha: string | undefined;

  const atIdx = body.lastIndexOf('@');
  if (atIdx !== -1) {
    const candidateSha = body.slice(atIdx + 1).trim();
    const prefix = body.slice(0, atIdx);
    // Only treat @ as SHA delimiter if prefix still contains a line specifier (`:` or `#L`)
    if (/[:#]/.test(prefix)) {
      if (!SHA_REGEX.test(candidateSha)) {
        throw new InvalidCitationError(
          'INVALID_SHA',
          raw,
          `Invalid commit SHA "${candidateSha}" in citation "${raw}"`,
        );
      }
      sha = candidateSha.toLowerCase();
      body = prefix;
    }
  }

  if (!sha) {
    if (!options?.defaultSha) {
      throw new InvalidCitationError(
        'MISSING_SHA',
        raw,
        `Citation "${raw}" is missing @sha and no defaultSha was provided`,
      );
    }
    if (!SHA_REGEX.test(options.defaultSha)) {
      throw new InvalidCitationError(
        'INVALID_SHA',
        raw,
        `Invalid defaultSha "${options.defaultSha}"`,
      );
    }
    sha = options.defaultSha.toLowerCase();
  }

  // Match either `#L<start>(-L?<end>)?` or `:<start>(-<end>)?` at the end of `body`
  const match = body.match(/^(.*?)(?:#L(-?\d+)(?:-L?(-?\d+))?|:(-?\d+)(?:-(-?\d+))?)$/i);
  if (!match) {
    throw new InvalidCitationError(
      'INVALID_FORMAT',
      raw,
      `Citation "${raw}" does not match path:start-end@sha or a supported variant`,
    );
  }

  const rawPath = match[1] ?? '';
  const startStr = match[2] ?? match[4];
  const endStr = match[3] ?? match[5] ?? startStr;

  if (!startStr || !endStr) {
    throw new InvalidCitationError('INVALID_FORMAT', raw, `Missing line range in "${raw}"`);
  }

  const startLine = Number.parseInt(startStr, 10);
  const endLine = Number.parseInt(endStr, 10);

  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine <= 0 ||
    endLine <= 0
  ) {
    throw new InvalidCitationError(
      'INVALID_LINE_NUMBER',
      raw,
      `Line numbers must be positive integers in "${raw}"`,
    );
  }

  if (startLine > endLine) {
    throw new InvalidCitationError(
      'REVERSED_RANGE',
      raw,
      `Reversed line range ${startLine}-${endLine} in "${raw}"`,
    );
  }

  const normalizedPath = normalizeCitationPath(rawPath);

  return CitationSchema.parse({
    path: normalizedPath,
    startLine,
    endLine,
    sha,
  });
}

/**
 * Formats a `Citation` into canonical `path:start-end@sha` string form.
 */
export function formatCitation(citation: Citation): string {
  const validated = CitationSchema.parse(citation);
  const cleanPath = normalizeCitationPath(validated.path);
  return `${cleanPath}:${validated.startLine}-${validated.endLine}@${validated.sha.toLowerCase()}`;
}

/**
 * Parses and re-formats a raw citation into canonical `path:start-end@sha` string form.
 */
export function normalizeCitation(raw: string, options?: ParseCitationOptions): string {
  return formatCitation(parseCitation(raw, options));
}
