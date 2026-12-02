import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PathConfinementError, walkRepoFiles } from './file-walker.js';
import { RepoNotFoundError, RepoTooLargeError } from './safe-clone.js';

describe('ingestion limits and subpath enforcement', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  async function makeFixtureTree(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'codetour-limits-test-'));
    tempDirs.push(root);
    await mkdir(join(root, 'packages', 'a'), { recursive: true });
    await mkdir(join(root, 'packages', 'b'), { recursive: true });

    await writeFile(join(root, 'README.md'), 'root\n', 'utf8');
    await writeFile(join(root, 'packages', 'a', 'one.ts'), 'export const one = 1;\n', 'utf8');
    await writeFile(join(root, 'packages', 'a', 'two.ts'), 'export const two = 2;\n', 'utf8');
    await writeFile(join(root, 'packages', 'b', 'three.ts'), 'export const three = 3;\n', 'utf8');
    return root;
  }

  it('allows repos at maxFileCount and throws RepoTooLargeError when just over', async () => {
    const root = await makeFixtureTree();

    const under = await walkRepoFiles(root, { maxFileCount: 4 });
    expect(under.totalKept).toBe(4);

    await expect(walkRepoFiles(root, { maxFileCount: 3 })).rejects.toBeInstanceOf(
      RepoTooLargeError,
    );
  });

  it('allows repos under maxTotalBytes and throws RepoTooLargeError when just over', async () => {
    const root = await makeFixtureTree();
    const full = await walkRepoFiles(root);
    const exactBytes = full.totalKeptBytes;

    const atLimit = await walkRepoFiles(root, { maxTotalBytes: exactBytes });
    expect(atLimit.totalKept).toBe(4);

    await expect(walkRepoFiles(root, { maxTotalBytes: exactBytes - 1 })).rejects.toBeInstanceOf(
      RepoTooLargeError,
    );
  });

  it('restricts walk to valid subpath and preserves repo-relative paths', async () => {
    const root = await makeFixtureTree();

    const report = await walkRepoFiles(root, { subpath: 'packages/a' });
    expect(report.files.map((f) => f.relativePath)).toEqual([
      'packages/a/one.ts',
      'packages/a/two.ts',
    ]);
  });

  it('rejects subpath traversal, absolute paths, and missing subpaths', async () => {
    const root = await makeFixtureTree();

    await expect(walkRepoFiles(root, { subpath: '../outside' })).rejects.toBeInstanceOf(
      PathConfinementError,
    );
    await expect(walkRepoFiles(root, { subpath: '/etc/passwd' })).rejects.toBeInstanceOf(
      PathConfinementError,
    );
    await expect(walkRepoFiles(root, { subpath: 'packages/%2e%2e' })).rejects.toBeInstanceOf(
      PathConfinementError,
    );
    await expect(walkRepoFiles(root, { subpath: 'packages/missing' })).rejects.toBeInstanceOf(
      RepoNotFoundError,
    );
  });
});
