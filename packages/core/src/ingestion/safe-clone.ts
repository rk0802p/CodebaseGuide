import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AppError } from '../errors.js';

const DEFAULT_CLONE_ROOT = resolve(process.cwd(), '.clones');
const SIZE_POLL_INTERVAL_MS = 150;

/**
 * Thrown when a repository exceeds the configured maximum size limit.
 */
export class RepoTooLargeError extends AppError {
  public constructor(message: string) {
    super('REPO_TOO_LARGE', message);
  }
}

/**
 * Thrown when a repository cannot be found at the remote URL or local path.
 */
export class RepoNotFoundError extends AppError {
  public constructor(message: string, options?: ErrorOptions) {
    super('REPO_NOT_FOUND', message, options);
  }
}

/**
 * Thrown when a repository is private, requires authentication, or is inaccessible.
 */
export class RepoPrivateOrMissingError extends AppError {
  public constructor(message: string, options?: ErrorOptions) {
    super('REPO_PRIVATE_OR_MISSING', message, options);
  }
}

/**
 * Thrown when a git clone operation exceeds the configured timeout.
 */
export class CloneTimeoutError extends AppError {
  public constructor(message: string) {
    super('CLONE_TIMEOUT', message);
  }
}

/**
 * Options controlling `safeClone` execution, isolation, and resource limits.
 */
export interface SafeCloneOptions {
  /** Base directory where `.clones/<uuid>` directories are created. */
  cloneRootDir?: string;
  /** Optional branch or tag ref to check out. */
  ref?: string;
  /** Maximum clone duration in milliseconds before aborting. */
  timeoutMs?: number;
  /** Maximum allowed directory size in bytes before aborting. */
  maxRepoSizeBytes?: number;
  /** Optional abort signal to cancel an in-flight clone. */
  signal?: AbortSignal;
  /** Optional override for the git executable path (primarily for testing). */
  gitBinary?: string;
  /** Optional custom spawn implementation (primarily for deterministic timeout tests). */
  spawnFn?: typeof spawn;
  /** Allow cloning a local filesystem path (for fixture tests only). */
  allowLocalPath?: boolean;
}

/**
 * Result returned by `safeClone` with the isolated clone directory and cleanup handle.
 */
export interface SafeCloneResult {
  /** Absolute path to the isolated clone directory. */
  cloneDir: string;
  /** Removes the isolated clone directory. Safe to call multiple times. */
  cleanup: () => Promise<void>;
}

/**
 * Recursively computes the total size in bytes of all regular files in a directory.
 *
 * @param dirPath - Root directory to measure.
 * @returns Total size in bytes.
 */
export async function getDirectorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await getDirectorySizeBytes(fullPath);
    } else if (entry.isFile()) {
      try {
        const info = await stat(fullPath);
        total += info.size;
      } catch {
        // Ignore files disappearing mid-walk
      }
    }
  }

  return total;
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'echo',
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_CONFIG_NOSYSTEM: '1',
  };

  if (process.env.PATH !== undefined) {
    env.PATH = process.env.PATH;
  }
  if (process.env.Path !== undefined) {
    env.Path = process.env.Path;
  }
  if (process.env.SYSTEMROOT !== undefined) {
    env.SYSTEMROOT = process.env.SYSTEMROOT;
  }
  if (process.env.WINDIR !== undefined) {
    env.WINDIR = process.env.WINDIR;
  }
  if (process.env.TMP !== undefined) {
    env.TMP = process.env.TMP;
  }
  if (process.env.TEMP !== undefined) {
    env.TEMP = process.env.TEMP;
  }

  return env;
}

async function removeDirectoryWithRetry(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 3) {
        throw err;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 75 * (attempt + 1)));
    }
  }
}

function classifyGitCloneFailure(stderr: string, url: string): AppError {
  const lower = stderr.toLowerCase();
  if (
    lower.includes('repository not found') ||
    lower.includes('does not exist') ||
    lower.includes('does not appear to be a git repository') ||
    lower.includes('not found') ||
    lower.includes('could not read from remote repository')
  ) {
    return new RepoNotFoundError(`Repository not found: ${url}`);
  }
  if (
    lower.includes('authentication failed') ||
    lower.includes('could not read username') ||
    lower.includes('terminal prompts disabled') ||
    lower.includes('permission denied')
  ) {
    return new RepoPrivateOrMissingError(`Repository is private or inaccessible: ${url}`);
  }
  return new RepoNotFoundError(
    `Failed to clone repository: ${stderr.trim() || 'unknown git error'}`,
  );
}

/**
 * Performs a hardened shallow git clone into an isolated `.clones/<uuid>` directory.
 *
 * Security & safety guarantees:
 * - Invokes `git` via argument array (`shell: false`) with `--` separating flags from URL/path.
 * - Disables git hooks (`core.hooksPath=/dev/null`), submodules, LFS smudge, symlinks, and credential helpers.
 * - Strips application secrets from child process environment.
 * - Enforces timeout and repository size limits, cleaning up the clone directory on any failure.
 *
 * @param cloneSource - Canonical HTTPS GitHub URL (or local fixture path when `allowLocalPath` is true).
 * @param options - Limits, ref, and directory configuration.
 * @returns Clone directory path and an idempotent `cleanup()` function.
 */
export async function safeClone(
  cloneSource: string,
  options: SafeCloneOptions = {},
): Promise<SafeCloneResult> {
  if (!options.allowLocalPath && !cloneSource.startsWith('https://github.com/')) {
    throw new RepoNotFoundError('safeClone requires a validated https://github.com/ URL');
  }

  const cloneRootDir = options.cloneRootDir ?? DEFAULT_CLONE_ROOT;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxRepoSizeBytes = options.maxRepoSizeBytes ?? 200 * 1024 * 1024;
  const gitBinary = options.gitBinary ?? 'git';
  const spawnImpl = options.spawnFn ?? spawn;

  await mkdir(cloneRootDir, { recursive: true });
  const cloneDir = join(cloneRootDir, randomUUID());

  const args: string[] = [
    'clone',
    '--depth',
    '1',
    '--no-recurse-submodules',
    '--single-branch',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'credential.helper=',
    '-c',
    'filter.lfs.smudge=',
    '-c',
    'filter.lfs.process=',
    '-c',
    'core.symlinks=false',
  ];

  if (options.ref !== undefined) {
    args.push('--branch', options.ref);
  }

  args.push('--', cloneSource, cloneDir);

  try {
    if (options.signal?.aborted) {
      throw new CloneTimeoutError('Clone aborted by caller signal');
    }

    await new Promise<void>((resolveClone, rejectClone) => {
      const child = spawnImpl(gitBinary, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSanitizedGitEnv(),
        windowsHide: true,
      });

      let stderr = '';
      let settled = false;
      let sizeCheckInFlight = false;

      const killChild = (): void => {
        try {
          child.kill('SIGKILL');
        } catch {
          child.kill();
        }
      };

      const onAbort = (): void => {
        killChild();
        finish(new CloneTimeoutError('Clone aborted by caller signal'));
      };

      options.signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutHandle = setTimeout(() => {
        killChild();
        finish(new CloneTimeoutError(`Clone timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const sizeInterval = setInterval(() => {
        if (settled || sizeCheckInFlight) {
          return;
        }
        sizeCheckInFlight = true;
        void getDirectorySizeBytes(cloneDir)
          .then((bytes) => {
            sizeCheckInFlight = false;
            if (!settled && bytes > maxRepoSizeBytes) {
              killChild();
              finish(
                new RepoTooLargeError(
                  `Repository exceeded max size limit of ${maxRepoSizeBytes} bytes`,
                ),
              );
            }
          })
          .catch(() => {
            sizeCheckInFlight = false;
          });
      }, SIZE_POLL_INTERVAL_MS);

      const finish = (err?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutHandle);
        clearInterval(sizeInterval);
        options.signal?.removeEventListener('abort', onAbort);
        if (err) {
          rejectClone(err);
        } else {
          resolveClone();
        }
      };

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 16_384) {
          stderr += chunk.toString('utf8');
        }
      });

      child.on('error', (err) => {
        finish(new RepoNotFoundError(`Failed to spawn git: ${err.message}`, { cause: err }));
      });

      child.on('close', (code) => {
        if (code === 0) {
          finish();
        } else {
          finish(classifyGitCloneFailure(stderr, cloneSource));
        }
      });
    });

    const finalBytes = await getDirectorySizeBytes(cloneDir);
    if (finalBytes > maxRepoSizeBytes) {
      throw new RepoTooLargeError(
        `Repository size (${finalBytes} bytes) exceeds limit of ${maxRepoSizeBytes} bytes`,
      );
    }

    return {
      cloneDir,
      cleanup: async () => {
        await removeDirectoryWithRetry(cloneDir);
      },
    };
  } catch (err) {
    await removeDirectoryWithRetry(cloneDir);
    throw err;
  }
}
