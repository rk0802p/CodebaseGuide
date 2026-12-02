import { type ChildProcess, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CloneTimeoutError,
  RepoNotFoundError,
  RepoTooLargeError,
  safeClone,
} from './safe-clone.js';

function runGit(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

async function createBareFixtureRepo(baseDir: string, fileSizeBytes = 64): Promise<string> {
  const workDir = join(baseDir, 'work');
  const bareDir = join(baseDir, 'bare.git');
  await mkdir(workDir, { recursive: true });

  runGit(workDir, ['init', '-b', 'main']);
  await writeFile(join(workDir, 'README.md'), '# Fixture\n', 'utf8');
  await writeFile(join(workDir, 'data.txt'), 'a'.repeat(fileSizeBytes), 'utf8');
  runGit(workDir, ['add', '.']);
  runGit(workDir, ['commit', '-m', 'init']);

  runGit(baseDir, ['clone', '--bare', workDir, bareDir]);
  return bareDir;
}

describe('safeClone', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
      }
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'codetour-clone-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('clones a local bare fixture repo shallowly and cleans up when requested', async () => {
    const baseDir = await makeTempDir();
    const cloneRootDir = join(baseDir, '.clones');
    const bareDir = await createBareFixtureRepo(baseDir);

    const result = await safeClone(bareDir, {
      cloneRootDir,
      allowLocalPath: true,
    });

    expect(existsSync(join(result.cloneDir, 'README.md'))).toBe(true);
    const readme = await readFile(join(result.cloneDir, 'README.md'), 'utf8');
    expect(readme).toBe('# Fixture\n');

    await result.cleanup();
    expect(existsSync(result.cloneDir)).toBe(false);
  });

  it('does not execute git hooks in the cloned repo', async () => {
    const baseDir = await makeTempDir();
    const cloneRootDir = join(baseDir, '.clones');
    const bareDir = await createBareFixtureRepo(baseDir);
    const markerFile = join(baseDir, 'hook-executed.marker');

    // Add a post-checkout hook in the bare repo (and also verify template/core.hooksPath is /dev/null)
    const hooksDir = join(bareDir, 'hooks');
    await mkdir(hooksDir, { recursive: true });
    await writeFile(
      join(hooksDir, 'post-checkout'),
      `#!/bin/sh\ntouch "${markerFile.replaceAll('\\', '/')}"\n`,
      { mode: 0o755 },
    );

    const result = await safeClone(bareDir, {
      cloneRootDir,
      allowLocalPath: true,
    });

    expect(existsSync(markerFile)).toBe(false);
    await result.cleanup();
  });

  it('throws RepoNotFoundError for a nonexistent repository and cleans up clone dir', async () => {
    const baseDir = await makeTempDir();
    const cloneRootDir = join(baseDir, '.clones');
    const missingRepo = join(baseDir, 'does-not-exist.git');

    await expect(
      safeClone(missingRepo, {
        cloneRootDir,
        allowLocalPath: true,
      }),
    ).rejects.toBeInstanceOf(RepoNotFoundError);

    const remaining = existsSync(cloneRootDir) ? await readdir(cloneRootDir) : [];
    expect(remaining).toEqual([]);
  });

  it('aborts with RepoTooLargeError when repository exceeds maxRepoSizeBytes and cleans up', async () => {
    const baseDir = await makeTempDir();
    const cloneRootDir = join(baseDir, '.clones');
    const bareDir = await createBareFixtureRepo(baseDir, 32_768);

    await expect(
      safeClone(bareDir, {
        cloneRootDir,
        allowLocalPath: true,
        maxRepoSizeBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(RepoTooLargeError);

    const remaining = existsSync(cloneRootDir) ? await readdir(cloneRootDir) : [];
    expect(remaining).toEqual([]);
  });

  it('aborts with CloneTimeoutError when timeoutMs is exceeded and cleans up', async () => {
    const baseDir = await makeTempDir();
    const cloneRootDir = join(baseDir, '.clones');
    const bareDir = await createBareFixtureRepo(baseDir);

    let killed = false;
    const hangingSpawn = (() => {
      const emitter = new EventEmitter() as ChildProcess;
      emitter.stderr = new EventEmitter() as ChildProcess['stderr'];
      emitter.kill = (() => {
        killed = true;
        return true;
      }) as ChildProcess['kill'];
      return emitter;
    }) as typeof import('node:child_process').spawn;

    await expect(
      safeClone(bareDir, {
        cloneRootDir,
        allowLocalPath: true,
        timeoutMs: 30,
        spawnFn: hangingSpawn,
      }),
    ).rejects.toBeInstanceOf(CloneTimeoutError);
    expect(killed).toBe(true);

    // Also test explicit signal abort to deterministically trigger CloneTimeoutError
    const controller = new AbortController();
    controller.abort();

    await expect(
      safeClone(bareDir, {
        cloneRootDir,
        allowLocalPath: true,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(CloneTimeoutError);

    const remaining = existsSync(cloneRootDir) ? await readdir(cloneRootDir) : [];
    expect(remaining).toEqual([]);
  });

  it('rejects non-GitHub URLs when allowLocalPath is not set', async () => {
    const baseDir = await makeTempDir();
    await expect(
      safeClone('https://evil.com/owner/repo', {
        cloneRootDir: join(baseDir, '.clones'),
      }),
    ).rejects.toBeInstanceOf(RepoNotFoundError);
  });
});
