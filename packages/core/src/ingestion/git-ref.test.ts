import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, getRepoById, updateRepoPin } from '../db/repositories.js';
import { GitRefResolutionError, resolveCloneRefInfo } from './git-ref.js';
import { safeClone } from './safe-clone.js';

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

describe('resolveCloneRefInfo and updateRepoPin', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
      }
    }
  });

  async function createMultiBranchBareRepo(): Promise<{
    baseDir: string;
    bareDir: string;
    mainSha: string;
    featureSha: string;
  }> {
    const baseDir = await mkdtemp(join(tmpdir(), 'codetour-ref-test-'));
    tempDirs.push(baseDir);
    const workDir = join(baseDir, 'work');
    const bareDir = join(baseDir, 'bare.git');
    await mkdir(workDir, { recursive: true });

    runGit(workDir, ['init', '-b', 'main']);
    await writeFile(join(workDir, 'README.md'), '# Main\n', 'utf8');
    runGit(workDir, ['add', '.']);
    runGit(workDir, ['commit', '-m', 'main commit']);
    const mainSha = runGit(workDir, ['rev-parse', 'HEAD']);

    runGit(workDir, ['checkout', '-b', 'feature/auth']);
    await writeFile(join(workDir, 'auth.ts'), 'export const x = 1;\n', 'utf8');
    runGit(workDir, ['add', '.']);
    runGit(workDir, ['commit', '-m', 'feature commit']);
    const featureSha = runGit(workDir, ['rev-parse', 'HEAD']);

    runGit(workDir, ['checkout', 'main']);
    runGit(baseDir, ['clone', '--bare', workDir, bareDir]);

    return { baseDir, bareDir, mainSha, featureSha };
  }

  it('resolves HEAD commit SHA and default branch matching git rev-parse HEAD', async () => {
    const { baseDir, bareDir, mainSha } = await createMultiBranchBareRepo();
    const cloned = await safeClone(bareDir, {
      cloneRootDir: join(baseDir, '.clones'),
      allowLocalPath: true,
    });

    const info = await resolveCloneRefInfo(cloned.cloneDir);
    expect(info.indexedSha).toBe(mainSha.toLowerCase());
    expect(info.shortSha).toBe(mainSha.slice(0, 7).toLowerCase());
    expect(info.defaultBranch).toBe('main');

    await cloned.cleanup();
  });

  it('honors a specific requested branch/ref', async () => {
    const { baseDir, bareDir, featureSha } = await createMultiBranchBareRepo();
    const cloned = await safeClone(bareDir, {
      cloneRootDir: join(baseDir, '.clones'),
      allowLocalPath: true,
      ref: 'feature/auth',
    });

    const info = await resolveCloneRefInfo(cloned.cloneDir, 'feature/auth');
    expect(info.indexedSha).toBe(featureSha.toLowerCase());
    expect(info.defaultBranch).toBe('feature/auth');

    await cloned.cleanup();
  });

  it('throws GitRefResolutionError for a non-git directory', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'codetour-notgit-'));
    tempDirs.push(emptyDir);

    await expect(resolveCloneRefInfo(emptyDir)).rejects.toBeInstanceOf(GitRefResolutionError);
  });

  it('persists indexed_sha and default_branch via updateRepoPin', async () => {
    const testUrl = process.env.TEST_DATABASE_URL;
    if (!testUrl) {
      throw new Error('TEST_DATABASE_URL is required for DB integration tests');
    }

    await resetTestDatabase(testUrl);
    const client = createDb(testUrl);
    try {
      const repo = await createRepo(client.db, {
        url: 'https://github.com/octocat/hello-world',
        owner: 'octocat',
        name: 'hello-world',
        status: 'cloning',
      });

      const sha = 'a'.repeat(40);
      const updated = await updateRepoPin(client.db, repo.id, {
        indexedSha: sha,
        defaultBranch: 'main',
      });

      expect(updated.indexedSha).toBe(sha);
      expect(updated.defaultBranch).toBe('main');

      const reloaded = await getRepoById(client.db, repo.id);
      expect(reloaded?.indexedSha).toBe(sha);
      expect(reloaded?.defaultBranch).toBe('main');
    } finally {
      await client.close();
    }
  });
});
