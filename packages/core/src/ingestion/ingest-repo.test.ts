import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, resetTestDatabase } from '../db/client.js';
import { getFilesByRepo, getRepoById } from '../db/repositories.js';
import { formatIngestSummary, ingestRepository } from './ingest-repo.js';

const execFileAsync = promisify(execFile);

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

describe('ingestRepository and CLI E2E', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
      }
    }
  });

  async function createFixtureBareRepo(): Promise<{
    baseDir: string;
    bareDir: string;
    headSha: string;
  }> {
    const baseDir = await mkdtemp(join(tmpdir(), 'codetour-ingest-e2e-'));
    tempDirs.push(baseDir);
    const workDir = join(baseDir, 'work');
    const bareDir = join(baseDir, 'bare.git');
    await mkdir(join(workDir, 'src'), { recursive: true });

    runGit(workDir, ['init', '-b', 'main']);
    await writeFile(
      join(workDir, 'package.json'),
      JSON.stringify({ name: 'fixture-app', version: '1.0.0' }),
      'utf8',
    );
    await writeFile(join(workDir, 'src', 'index.ts'), 'export const hello = "world";\n', 'utf8');
    await writeFile(join(workDir, 'src', 'index.test.ts'), 'export const t = 1;\n', 'utf8');
    await writeFile(join(workDir, 'main.py'), 'def main():\n    return 1\n', 'utf8');
    await writeFile(join(workDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');

    runGit(workDir, ['add', '.']);
    runGit(workDir, ['commit', '-m', 'fixture init']);
    const headSha = runGit(workDir, ['rev-parse', 'HEAD']);
    runGit(baseDir, ['clone', '--bare', workDir, bareDir]);

    return { baseDir, bareDir, headSha };
  }

  it('ingests a local bare fixture repo end-to-end and cleans up clone dir', async () => {
    const testUrl = process.env.TEST_DATABASE_URL;
    if (!testUrl) {
      throw new Error('TEST_DATABASE_URL is required for DB integration tests');
    }

    await resetTestDatabase(testUrl);
    const { baseDir, bareDir, headSha } = await createFixtureBareRepo();
    const cloneRootDir = join(baseDir, '.clones');
    const contentStoreDir = join(baseDir, '.content-store');
    const client = createDb(testUrl);

    try {
      const summary = await ingestRepository({
        db: client.db,
        url: bareDir,
        cloneRootDir,
        contentStoreDir,
        allowLocalPathForTests: true,
      });

      expect(summary.indexedSha).toBe(headSha.toLowerCase());
      expect(summary.defaultBranch).toBe('main');
      expect(summary.filesKept).toBe(4);
      expect(summary.skippedCounts.lockfile).toBe(1);
      expect(summary.languages.typescript).toBe(2);
      expect(summary.languages.python).toBe(1);
      expect(summary.packages).toEqual([{ name: 'fixture-app', rootPath: '.', ecosystem: 'node' }]);

      const formatted = formatIngestSummary(summary);
      expect(formatted).toContain(summary.shortSha);
      expect(formatted).toContain('fixture-app');

      const repoRow = await getRepoById(client.db, summary.repoId);
      expect(repoRow?.status).toBe('ingested');
      expect(repoRow?.indexedSha).toBe(headSha.toLowerCase());

      const fileRows = await getFilesByRepo(client.db, summary.repoId);
      expect(fileRows).toHaveLength(4);

      const remainingClones = existsSync(cloneRootDir) ? await readdir(cloneRootDir) : [];
      expect(remainingClones).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('runs scripts/ingest.ts CLI against a local bare fixture repo and rejects invalid URLs', async () => {
    const testUrl = process.env.TEST_DATABASE_URL;
    if (!testUrl) {
      throw new Error('TEST_DATABASE_URL is required for DB integration tests');
    }

    await resetTestDatabase(testUrl);
    const { bareDir, headSha } = await createFixtureBareRepo();
    const repoRoot = resolve(process.cwd(), '../..');
    const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const ingestScript = join(repoRoot, 'scripts', 'ingest.ts');

    const { stdout } = await execFileAsync(process.execPath, [tsxCli, ingestScript, bareDir], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: testUrl,
        CODETOUR_ALLOW_LOCAL_FIXTURE: '1',
      },
      timeout: 30_000,
      windowsHide: true,
    });

    expect(stdout).toContain(`main @ ${headSha.slice(0, 7).toLowerCase()}`);
    expect(stdout).toContain('Files kept: 4');
    expect(stdout).toContain('fixture-app (node)');

    await expect(
      execFileAsync(process.execPath, [tsxCli, ingestScript, 'https://evil.com/owner/repo'], {
        cwd: repoRoot,
        env: {
          ...process.env,
          DATABASE_URL: testUrl,
        },
        timeout: 15_000,
        windowsHide: true,
      }),
    ).rejects.toThrow();
  }, 30_000);
});
