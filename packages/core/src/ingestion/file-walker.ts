import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { extname, join, posix, relative, resolve, sep } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { AppError } from '../errors.js';
import { RepoNotFoundError, RepoTooLargeError } from './safe-clone.js';

const DEFAULT_MAX_FILE_BYTES = 524_288;
const DEFAULT_MAX_FILE_COUNT = 10_000;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MINIFIED_MAX_LINE_LENGTH = 2_000;
const BINARY_PROBE_BYTES = 8_192;
const GENERATED_HEADER_BYTES = 1_024;

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', '.next']);

const LOCKFILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'poetry.lock',
  'pipfile.lock',
  'cargo.lock',
  'gemfile.lock',
  'composer.lock',
  'uv.lock',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.tiff',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.wav',
  '.ogg',
  '.webm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.pyc',
  '.pyo',
  '.class',
  '.jar',
  '.sqlite',
  '.db',
]);

/**
 * Reason a file or directory was skipped during repository walking.
 */
export type SkipReason =
  | 'ignored_dir'
  | 'gitignore'
  | 'lockfile'
  | 'source_map'
  | 'minified'
  | 'binary'
  | 'generated'
  | 'too_large'
  | 'symlink_escape'
  | 'invalid_path';

/**
 * Metadata and content for a kept repository file.
 */
export interface WalkedFile {
  /** Forward-slash relative path from repository root. */
  relativePath: string;
  /** Absolute path on disk inside the clone directory. */
  absolutePath: string;
  /** File size in bytes. */
  sizeBytes: number;
  /** 1-indexed line count (0 for empty files). */
  lineCount: number;
  /** SHA-256 hex digest of the raw file bytes. */
  contentHash: string;
  /** Raw UTF-8 decoded file text. */
  content: string;
}

/**
 * Summary counts and kept files produced by `walkRepoFiles`.
 */
export interface WalkReport {
  /** Kept files in deterministic lexicographical path order. */
  files: WalkedFile[];
  /** Counts of skipped entries grouped by skip reason. */
  skippedCounts: Record<SkipReason, number>;
  /** Individual skipped paths and their reasons. */
  skippedFiles: Array<{ path: string; reason: SkipReason }>;
  /** Total number of kept files. */
  totalKept: number;
  /** Total number of skipped entries. */
  totalSkipped: number;
  /** Total byte size of all kept files. */
  totalKeptBytes: number;
}

/**
 * Options for `walkRepoFiles`.
 */
export interface WalkRepoOptions {
  /** Maximum allowed file size in bytes (defaults to 512 KiB). */
  maxFileBytes?: number;
  /** Maximum number of kept files before aborting with `REPO_TOO_LARGE`. */
  maxFileCount?: number;
  /** Maximum total kept bytes before aborting with `REPO_TOO_LARGE`. */
  maxTotalBytes?: number;
  /** Optional subdirectory (relative to repo root) to restrict the walk to. */
  subpath?: string;
  /** Whether to respect `.gitignore` files (defaults to `true`). */
  respectGitignore?: boolean;
}

/**
 * Thrown when a path traversal or invalid path is encountered during walking.
 */
export class PathConfinementError extends AppError {
  public constructor(message: string) {
    super('INVALID_REPO_URL', message);
  }
}

function createEmptySkipCounts(): Record<SkipReason, number> {
  return {
    ignored_dir: 0,
    gitignore: 0,
    lockfile: 0,
    source_map: 0,
    minified: 0,
    binary: 0,
    generated: 0,
    too_large: 0,
    symlink_escape: 0,
    invalid_path: 0,
  };
}

function isInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  if (candidateRealPath === rootRealPath) {
    return true;
  }
  const prefix = rootRealPath.endsWith(sep) ? rootRealPath : `${rootRealPath}${sep}`;
  return candidateRealPath.startsWith(prefix);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function isMinifiedFile(fileName: string, text: string): boolean {
  const lower = fileName.toLowerCase();
  if (
    lower.endsWith('.min.js') ||
    lower.endsWith('.min.mjs') ||
    lower.endsWith('.min.cjs') ||
    lower.endsWith('.min.css')
  ) {
    return true;
  }

  if (text.length === 0) {
    return false;
  }

  // Check first 16 KiB for an excessively long single line (common in minified bundles)
  const sample = text.slice(0, 16_384);
  const lines = sample.split('\n');
  for (const line of lines) {
    if (line.length > MINIFIED_MAX_LINE_LENGTH) {
      return true;
    }
  }

  return false;
}

function hasGeneratedMarker(text: string): boolean {
  const header = text.slice(0, GENERATED_HEADER_BYTES);
  if (header.includes('@generated')) {
    return true;
  }
  const upper = header.toUpperCase();
  return upper.includes('DO NOT EDIT') || upper.includes('AUTO-GENERATED');
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
    }
  }
  return lines;
}

async function loadGitignoreMatcher(dirPath: string): Promise<Ignore | undefined> {
  try {
    const raw = await readFile(join(dirPath, '.gitignore'), 'utf8');
    const matcher = ignore();
    matcher.add(raw);
    return matcher;
  } catch {
    return undefined;
  }
}

interface ScopedMatcher {
  baseRelDir: string;
  matcher: Ignore;
}

function isGitignored(
  relPath: string,
  isDir: boolean,
  matchers: readonly ScopedMatcher[],
): boolean {
  for (const { baseRelDir, matcher } of matchers) {
    let subRel = relPath;
    if (baseRelDir.length > 0) {
      const prefix = `${baseRelDir}/`;
      if (!relPath.startsWith(prefix)) {
        continue;
      }
      subRel = relPath.slice(prefix.length);
    }
    const target = isDir ? `${subRel}/` : subRel;
    if (matcher.ignores(target)) {
      return true;
    }
  }
  return false;
}

function normalizeSubpath(rawSubpath: string): string {
  const normalized = rawSubpath
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '');
  if (normalized.length === 0 || normalized === '.') {
    return '';
  }
  if (rawSubpath.trim().startsWith('/') || /^[a-zA-Z]:/.test(rawSubpath.trim())) {
    throw new PathConfinementError(`Subpath must be relative: ${rawSubpath}`);
  }
  if (normalized.includes('%') || normalized.includes('..')) {
    throw new PathConfinementError(`Subpath must not contain traversal segments: ${rawSubpath}`);
  }
  const segments = normalized.split('/');
  if (segments.some((s) => s.length === 0 || s === '.' || s === '..')) {
    throw new PathConfinementError(`Invalid subpath: ${rawSubpath}`);
  }
  return normalized;
}

/**
 * Walks a cloned repository tree deterministically, applying ignore rules,
 * binary/minified/generated/size filters, `.gitignore` rules, and symlink confinement.
 *
 * @param rootDir - Absolute or relative path to the repository root.
 * @param options - Optional walk configuration (`maxFileBytes`, `maxFileCount`, `maxTotalBytes`, `subpath`, `respectGitignore`).
 * @returns Kept files and a detailed skipped-reason report.
 * @throws {RepoTooLargeError} When `maxFileCount` or `maxTotalBytes` is exceeded.
 * @throws {PathConfinementError} When `subpath` attempts traversal or escapes root.
 * @throws {RepoNotFoundError} When `subpath` does not exist or is not a directory.
 */
export async function walkRepoFiles(
  rootDir: string,
  options: WalkRepoOptions = {},
): Promise<WalkReport> {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFileCount = options.maxFileCount ?? DEFAULT_MAX_FILE_COUNT;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const respectGitignore = options.respectGitignore ?? true;
  const resolvedRoot = resolve(rootDir);
  const rootRealPath = await realpath(resolvedRoot);

  const normalizedSubpath = options.subpath !== undefined ? normalizeSubpath(options.subpath) : '';
  let startDir = resolvedRoot;
  const initialMatchers: ScopedMatcher[] = [];

  if (normalizedSubpath.length > 0) {
    startDir = resolve(resolvedRoot, normalizedSubpath);
    const relCheck = relative(resolvedRoot, startDir);
    if (relCheck.startsWith('..')) {
      throw new PathConfinementError(`Subpath escapes repository root: ${options.subpath}`);
    }

    let subStat: import('node:fs').Stats;
    try {
      subStat = await lstat(startDir);
    } catch {
      throw new RepoNotFoundError(`Subpath does not exist in repository: ${normalizedSubpath}`);
    }
    if (subStat.isSymbolicLink() || !subStat.isDirectory()) {
      throw new PathConfinementError(
        `Subpath must be a non-symlink directory: ${normalizedSubpath}`,
      );
    }
    const subRealPath = await realpath(startDir);
    if (!isInsideRoot(subRealPath, rootRealPath)) {
      throw new PathConfinementError(`Subpath escapes repository root: ${options.subpath}`);
    }

    if (respectGitignore) {
      const rootMatcher = await loadGitignoreMatcher(resolvedRoot);
      if (rootMatcher) {
        initialMatchers.push({ baseRelDir: '', matcher: rootMatcher });
      }
      const subParts = normalizedSubpath.split('/');
      for (let i = 0; i < subParts.length - 1; i++) {
        const prefixRel = subParts.slice(0, i + 1).join('/');
        const parentMatcher = await loadGitignoreMatcher(resolve(resolvedRoot, prefixRel));
        if (parentMatcher) {
          initialMatchers.push({ baseRelDir: prefixRel, matcher: parentMatcher });
        }
      }
    }
  }

  const files: WalkedFile[] = [];
  const skippedCounts = createEmptySkipCounts();
  const skippedFiles: Array<{ path: string; reason: SkipReason }> = [];
  let totalKeptBytes = 0;

  const recordSkip = (path: string, reason: SkipReason): void => {
    skippedCounts[reason]++;
    skippedFiles.push({ path, reason });
  };

  async function walkDir(
    currentDir: string,
    currentRelDir: string,
    activeMatchers: readonly ScopedMatcher[],
  ): Promise<void> {
    let nextMatchers = activeMatchers;
    if (respectGitignore) {
      const localMatcher = await loadGitignoreMatcher(currentDir);
      if (localMatcher) {
        nextMatchers = [...activeMatchers, { baseRelDir: currentRelDir, matcher: localMatcher }];
      }
    }

    const entries: Dirent[] = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const name = entry.name;
      if (name === '.' || name === '..' || name.includes('..')) {
        const badPath = currentRelDir ? `${currentRelDir}/${name}` : name;
        recordSkip(badPath, 'invalid_path');
        continue;
      }

      const relPath = currentRelDir ? posix.join(currentRelDir, name) : name;
      const absPath = join(currentDir, name);

      // Verify resolved path stays inside root
      const relFromRoot = relative(resolvedRoot, absPath);
      if (relFromRoot.startsWith('..')) {
        recordSkip(relPath, 'invalid_path');
        continue;
      }

      const lstatInfo = await lstat(absPath);
      if (lstatInfo.isSymbolicLink()) {
        try {
          const targetReal = await realpath(absPath);
          if (!isInsideRoot(targetReal, rootRealPath)) {
            recordSkip(relPath, 'symlink_escape');
            continue;
          }
        } catch {
          // Broken symlink or unreadable target -> treat as escape/unsafe
          recordSkip(relPath, 'symlink_escape');
          continue;
        }
        // Even for intra-repo symlinks, skip to avoid cycles and duplicate indexing
        recordSkip(relPath, 'symlink_escape');
        continue;
      }

      if (lstatInfo.isDirectory()) {
        if (IGNORED_DIRS.has(name)) {
          recordSkip(relPath, 'ignored_dir');
          continue;
        }
        if (respectGitignore && isGitignored(relPath, true, nextMatchers)) {
          recordSkip(relPath, 'gitignore');
          continue;
        }
        await walkDir(absPath, relPath, nextMatchers);
        continue;
      }

      if (!lstatInfo.isFile()) {
        continue;
      }

      if (respectGitignore && isGitignored(relPath, false, nextMatchers)) {
        recordSkip(relPath, 'gitignore');
        continue;
      }

      const lowerName = name.toLowerCase();
      if (LOCKFILES.has(lowerName)) {
        recordSkip(relPath, 'lockfile');
        continue;
      }

      if (lowerName.endsWith('.map')) {
        recordSkip(relPath, 'source_map');
        continue;
      }

      const ext = extname(lowerName);
      if (BINARY_EXTENSIONS.has(ext)) {
        recordSkip(relPath, 'binary');
        continue;
      }

      if (lstatInfo.size > maxFileBytes) {
        recordSkip(relPath, 'too_large');
        continue;
      }

      const buf = await readFile(absPath);
      if (buf.length > maxFileBytes) {
        recordSkip(relPath, 'too_large');
        continue;
      }

      if (isBinaryBuffer(buf)) {
        recordSkip(relPath, 'binary');
        continue;
      }

      const text = buf.toString('utf8');

      if (isMinifiedFile(name, text)) {
        recordSkip(relPath, 'minified');
        continue;
      }

      if (hasGeneratedMarker(text)) {
        recordSkip(relPath, 'generated');
        continue;
      }

      const contentHash = createHash('sha256').update(buf).digest('hex');
      const lineCount = countLines(text);

      if (files.length >= maxFileCount) {
        throw new RepoTooLargeError(
          `Repository kept file count exceeds maximum limit of ${maxFileCount}`,
        );
      }
      if (totalKeptBytes + buf.length > maxTotalBytes) {
        throw new RepoTooLargeError(
          `Repository kept size exceeds maximum limit of ${maxTotalBytes} bytes`,
        );
      }

      files.push({
        relativePath: relPath,
        absolutePath: absPath,
        sizeBytes: buf.length,
        lineCount,
        contentHash,
        content: text,
      });
      totalKeptBytes += buf.length;
    }
  }

  await walkDir(startDir, normalizedSubpath, initialMatchers);

  let totalSkipped = 0;
  for (const count of Object.values(skippedCounts)) {
    totalSkipped += count;
  }

  return {
    files,
    skippedCounts,
    skippedFiles,
    totalKept: files.length,
    totalSkipped,
    totalKeptBytes,
  };
}
