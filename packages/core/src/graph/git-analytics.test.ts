import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeGitAnalytics } from './git-analytics.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    shell: false,
    env: { ...process.env, ...env },
  });
  return stdout;
}

describe('computeGitAnalytics', () => {
  let tempRoot: string;

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codetour-git-analytics-'));
  });

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('computes exact churn, distinct authors, last-changed date, and co-change pairs from commit history', async () => {
    const repoDir = path.join(tempRoot, 'history-repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    await git(repoDir, ['init', '-b', 'main']);

    const commitAs = async (
      name: string,
      email: string,
      dateIso: string,
      message: string,
      files: Record<string, string>,
    ) => {
      for (const [rel, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(repoDir, rel), content, 'utf8');
      }
      await git(repoDir, ['add', '.']);
      await git(
        repoDir,
        ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-m', message],
        {
          GIT_AUTHOR_DATE: dateIso,
          GIT_COMMITTER_DATE: dateIso,
        },
      );
    };

    await commitAs('Alice', 'alice@example.com', '2026-01-01T10:00:00Z', 'c1', {
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
    });
    await commitAs('Bob', 'bob@example.com', '2026-01-02T12:00:00Z', 'c2', {
      'src/a.ts': 'export const a = 2;\n',
      'src/b.ts': 'export const b = 2;\n',
    });
    await commitAs('Alice', 'alice@example.com', '2026-01-03T15:30:00Z', 'c3', {
      'src/a.ts': 'export const a = 3;\n',
      'src/c.ts': 'export const c = 1;\n',
    });

    const result = await computeGitAnalytics(repoDir, { maxCommits: 50 });
    expect(result.status).toBe('available');
    if (result.status !== 'available') {
      throw new Error('Expected available analytics');
    }

    expect(result.commitCount).toBe(3);

    const byPath = new Map(result.stats.map((s) => [s.path, s]));
    const statA = byPath.get('src/a.ts');
    const statB = byPath.get('src/b.ts');
    const statC = byPath.get('src/c.ts');

    expect(statA).toMatchObject({
      path: 'src/a.ts',
      churnCommits: 3,
      distinctAuthors: 2,
      coChange: { 'src/b.ts': 2, 'src/c.ts': 1 },
    });
    expect(statA?.lastChangedAt?.toISOString()).toBe('2026-01-03T15:30:00.000Z');

    expect(statB).toMatchObject({
      path: 'src/b.ts',
      churnCommits: 2,
      distinctAuthors: 2,
      coChange: { 'src/a.ts': 2 },
    });
    expect(statB?.lastChangedAt?.toISOString()).toBe('2026-01-02T12:00:00.000Z');

    expect(statC).toMatchObject({
      path: 'src/c.ts',
      churnCommits: 1,
      distinctAuthors: 1,
      coChange: { 'src/a.ts': 1 },
    });
  });

  it('returns unavailable gracefully for shallow-only repo when deepen is unavailable, and deepens when possible', async () => {
    const srcDir = path.join(tempRoot, 'history-repo');
    const shallowUnavailableDir = path.join(tempRoot, 'shallow-unavailable');
    const shallowDeepenDir = path.join(tempRoot, 'shallow-deepen');

    const fileUrl = pathToFileURL(srcDir).href;
    await execFileAsync('git', ['clone', '--depth', '1', fileUrl, shallowUnavailableDir], {
      shell: false,
    });
    // Remove origin so deepen fails, simulating unreachable remote
    await git(shallowUnavailableDir, ['remote', 'remove', 'origin']);

    const unavailableRes = await computeGitAnalytics(shallowUnavailableDir, { maxCommits: 10 });
    expect(unavailableRes).toEqual({
      status: 'unavailable',
      reason: 'shallow_clone_without_history',
      stats: [],
    });

    // Now test bounded deepen from local file:// origin
    await execFileAsync('git', ['clone', '--depth', '1', fileUrl, shallowDeepenDir], {
      shell: false,
    });
    const deepenedRes = await computeGitAnalytics(shallowDeepenDir, { maxCommits: 10 });
    expect(deepenedRes.status).toBe('available');
    if (deepenedRes.status === 'available') {
      expect(deepenedRes.commitCount).toBe(3);
    }
  }, 15_000);
});
