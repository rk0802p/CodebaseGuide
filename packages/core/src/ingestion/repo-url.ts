import { AppError } from '../errors.js';

/**
 * Maximum allowed length for a submitted repository URL.
 */
export const MAX_REPO_URL_LENGTH = 2048;

const OWNER_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
const REPO_PATTERN = /^[a-zA-Z0-9._-]{1,100}$/;
const REF_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Normalized GitHub repository coordinates extracted from a validated URL.
 */
export interface ParsedRepoUrl {
  /** GitHub organization or user login. */
  owner: string;
  /** Repository name (with any `.git` suffix stripped). */
  repo: string;
  /** Optional branch or ref name from a `/tree/<ref>` path. */
  ref?: string;
  /** Canonical HTTPS clone URL (`https://github.com/<owner>/<repo>`). */
  canonicalUrl: string;
}

/**
 * Typed error thrown when a repository URL fails validation or normalization.
 */
export class InvalidRepoUrlError extends AppError {
  /**
   * Creates an InvalidRepoUrlError with code `INVALID_REPO_URL`.
   *
   * @param message - Explanation of why the URL was rejected.
   */
  public constructor(message: string) {
    super('INVALID_REPO_URL', message);
  }
}

function isValidRefSegments(segments: readonly string[]): boolean {
  if (segments.length === 0) {
    return false;
  }

  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('..') ||
      segment.startsWith('.') ||
      segment.endsWith('.') ||
      segment.endsWith('.lock') ||
      !REF_SEGMENT_PATTERN.test(segment)
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Validates and normalizes a public GitHub repository URL.
 *
 * Accepts `https://github.com/{owner}/{repo}` with optional `.git` suffix,
 * trailing slash, or `/tree/{branch}` path. Rejects non-HTTPS schemes,
 * non-GitHub hosts, IP addresses, explicit ports, embedded credentials,
 * path traversal, query strings, fragments, and non-ASCII/odd characters.
 *
 * @param rawUrl - User-supplied repository URL string.
 * @returns Normalized `{ owner, repo, ref?, canonicalUrl }`.
 * @throws {InvalidRepoUrlError} When the input is not a valid GitHub repository URL.
 */
export function parseRepoUrl(rawUrl: string): ParsedRepoUrl {
  const trimmed = rawUrl.trim();

  if (trimmed.length === 0) {
    throw new InvalidRepoUrlError('Repository URL must not be empty');
  }
  if (trimmed.length > MAX_REPO_URL_LENGTH) {
    throw new InvalidRepoUrlError(
      `Repository URL exceeds maximum length of ${MAX_REPO_URL_LENGTH}`,
    );
  }
  if (hasControlOrWhitespace(trimmed)) {
    throw new InvalidRepoUrlError(
      'Repository URL must not contain whitespace or control characters',
    );
  }
  if (trimmed.includes('\\')) {
    throw new InvalidRepoUrlError('Repository URL must not contain backslashes');
  }
  // Reject non-ASCII characters anywhere in the raw input (e.g. unicode lookalikes)
  if (!/^[\x21-\x7e]+$/.test(trimmed)) {
    throw new InvalidRepoUrlError('Repository URL must contain only printable ASCII characters');
  }

  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd === -1) {
    throw new InvalidRepoUrlError('Repository URL must include the https:// scheme');
  }

  const scheme = trimmed.slice(0, schemeEnd).toLowerCase();
  if (scheme !== 'https') {
    throw new InvalidRepoUrlError('Repository URL must use the https:// scheme');
  }

  const afterScheme = trimmed.slice(schemeEnd + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const rawAuthority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  const rawPathAndRest = pathStart === -1 ? '' : afterScheme.slice(pathStart);
  const rawQueryOrHash = rawPathAndRest.search(/[?#]/);
  const rawPath = rawQueryOrHash === -1 ? rawPathAndRest : rawPathAndRest.slice(0, rawQueryOrHash);

  if (rawAuthority.includes('@')) {
    throw new InvalidRepoUrlError('Repository URL must not contain credentials or @ in authority');
  }
  if (rawAuthority.includes(':')) {
    throw new InvalidRepoUrlError('Repository URL must not specify a port');
  }
  if (rawPath.includes('%')) {
    throw new InvalidRepoUrlError(
      'Repository URL path must not contain percent-encoded characters',
    );
  }
  if (
    rawPath
      .slice(1)
      .split('/')
      .some((s) => s === '.' || s === '..')
  ) {
    throw new InvalidRepoUrlError('Repository URL path must not contain dot traversal segments');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidRepoUrlError('Repository URL is malformed');
  }

  if (parsed.protocol !== 'https:') {
    throw new InvalidRepoUrlError('Repository URL must use the https:// scheme');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new InvalidRepoUrlError('Repository URL must not contain credentials');
  }
  if (parsed.port !== '') {
    throw new InvalidRepoUrlError('Repository URL must not specify a port');
  }
  if (parsed.hostname !== 'github.com') {
    throw new InvalidRepoUrlError('Only github.com repository URLs are supported');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new InvalidRepoUrlError('Repository URL must not contain query parameters or fragments');
  }

  const rawPathname = parsed.pathname;
  if (rawPathname.includes('%')) {
    throw new InvalidRepoUrlError(
      'Repository URL path must not contain percent-encoded characters',
    );
  }

  const normalizedPath = rawPathname.endsWith('/') ? rawPathname.slice(0, -1) : rawPathname;
  if (!normalizedPath.startsWith('/')) {
    throw new InvalidRepoUrlError('Repository URL must include owner and repository name');
  }

  const segments = normalizedPath.slice(1).split('/');
  if (segments.some((s) => s.length === 0 || s === '.' || s === '..')) {
    throw new InvalidRepoUrlError('Repository URL path contains invalid or traversal segments');
  }

  const owner = segments[0];
  const rawRepo = segments[1];
  if (!owner || !rawRepo) {
    throw new InvalidRepoUrlError('Repository URL must include both owner and repository name');
  }

  if (!OWNER_PATTERN.test(owner)) {
    throw new InvalidRepoUrlError(`Invalid GitHub owner name: ${owner}`);
  }

  let repo = rawRepo;
  let ref: string | undefined;

  if (segments.length === 2) {
    if (repo.endsWith('.git')) {
      repo = repo.slice(0, -4);
    }
  } else if (segments.length >= 4 && segments[2] === 'tree') {
    if (repo.endsWith('.git')) {
      throw new InvalidRepoUrlError('Repository URL cannot combine .git suffix with /tree/ ref');
    }
    const refSegments = segments.slice(3);
    if (!isValidRefSegments(refSegments)) {
      throw new InvalidRepoUrlError('Invalid branch or ref name in /tree/ path');
    }
    ref = refSegments.join('/');
  } else {
    throw new InvalidRepoUrlError(
      'Repository URL must be https://github.com/<owner>/<repo> or .../tree/<branch>',
    );
  }

  if (
    repo.length === 0 ||
    repo === '.' ||
    repo === '..' ||
    repo.includes('..') ||
    !REPO_PATTERN.test(repo)
  ) {
    throw new InvalidRepoUrlError(`Invalid GitHub repository name: ${rawRepo}`);
  }

  const result: ParsedRepoUrl = {
    owner,
    repo,
    canonicalUrl: `https://github.com/${owner}/${repo}`,
  };
  if (ref !== undefined) {
    result.ref = ref;
  }

  return result;
}
