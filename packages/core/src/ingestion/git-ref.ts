import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError } from '../errors.js';

const execFileAsync = promisify(execFile);
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const GIT_REF_TIMEOUT_MS = 10_000;

/**
 * Resolved commit SHA and branch information from a cloned repository.
 */
export interface CloneRefInfo {
  /** Full 40-character lowercase commit SHA at `HEAD`. */
  indexedSha: string;
  /** Short 7-character commit SHA prefix. */
  shortSha: string;
  /** Resolved default branch (or checked-out branch/ref). */
  defaultBranch: string;
}

/**
 * Thrown when git SHA or branch resolution fails on a cloned directory.
 */
export class GitRefResolutionError extends AppError {
  public constructor(message: string, options?: ErrorOptions) {
    super('REPO_NOT_FOUND', message, options);
  }
}

async function runGitQuery(cloneDir: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cloneDir, ...args], {
    timeout: GIT_REF_TIMEOUT_MS,
    windowsHide: true,
    env: {
      PATH: process.env.PATH ?? '',
      Path: process.env.Path ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? '',
      WINDIR: process.env.WINDIR ?? '',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return stdout.trim();
}

/**
 * Resolves the checked-out commit SHA (`HEAD`) and default branch for a cloned repository.
 *
 * @param cloneDir - Path to the cloned working tree.
 * @param requestedRef - Optional ref explicitly requested during clone.
 * @returns Normalized `{ indexedSha, shortSha, defaultBranch }`.
 * @throws {GitRefResolutionError} When `HEAD` cannot be resolved to a valid 40-char SHA.
 */
export async function resolveCloneRefInfo(
  cloneDir: string,
  requestedRef?: string,
): Promise<CloneRefInfo> {
  let rawSha: string;
  try {
    rawSha = await runGitQuery(cloneDir, ['rev-parse', 'HEAD']);
  } catch (err) {
    throw new GitRefResolutionError('Failed to resolve HEAD commit SHA', { cause: err });
  }

  const indexedSha = rawSha.toLowerCase();
  if (!FULL_SHA_PATTERN.test(indexedSha)) {
    throw new GitRefResolutionError(`Invalid commit SHA resolved from HEAD: ${rawSha}`);
  }

  let defaultBranch = requestedRef;

  if (!defaultBranch) {
    try {
      const originHead = await runGitQuery(cloneDir, [
        'symbolic-ref',
        '--short',
        'refs/remotes/origin/HEAD',
      ]);
      if (originHead.startsWith('origin/')) {
        defaultBranch = originHead.slice('origin/'.length);
      } else if (originHead.length > 0) {
        defaultBranch = originHead;
      }
    } catch {
      // Fallback to current branch below
    }
  }

  if (!defaultBranch) {
    try {
      const abbrev = await runGitQuery(cloneDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (abbrev.length > 0 && abbrev !== 'HEAD') {
        defaultBranch = abbrev;
      }
    } catch {
      // Fallback to 'main' below
    }
  }

  return {
    indexedSha,
    shortSha: indexedSha.slice(0, 7),
    defaultBranch: defaultBranch ?? 'main',
  };
}
