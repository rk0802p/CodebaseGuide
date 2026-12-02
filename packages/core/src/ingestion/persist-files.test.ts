import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, getFilesByRepo } from '../db/repositories.js';
import type { WalkedFile } from './file-walker.js';
import { ContentStoreError, persistIngestedFiles, readFromContentStore } from './persist-files.js';

function makeWalkedFile(relativePath: string, content: string): WalkedFile {
  return {
    relativePath,
    absolutePath: `/clone/${relativePath}`,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    lineCount: content.split('\n').length,
    contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
    content,
  };
}

describe('persistIngestedFiles', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  async function makeStoreDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'codetour-store-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('persists files idempotently, detects changed hashes, removes deleted files, and serves content store', async () => {
    const testUrl = process.env.TEST_DATABASE_URL;
    if (!testUrl) {
      throw new Error('TEST_DATABASE_URL is required for DB integration tests');
    }

    await resetTestDatabase(testUrl);
    const client = createDb(testUrl);
    const storeDir = await makeStoreDir();

    try {
      const repo = await createRepo(client.db, {
        url: 'https://github.com/octocat/hello-world',
        owner: 'octocat',
        name: 'hello-world',
        status: 'cloning',
      });

      const fileA = makeWalkedFile('src/a.ts', 'export const a = 1;\n');
      const fileB = makeWalkedFile('src/b.test.ts', 'export const b = 2;\n');

      // First ingest
      const first = await persistIngestedFiles(client.db, repo.id, [fileA, fileB], storeDir);
      expect(first.upsertedCount).toBe(2);
      expect(first.addedPaths).toEqual(['src/a.ts', 'src/b.test.ts']);
      expect(first.changedPaths).toEqual([]);
      expect(first.removedPaths).toEqual([]);

      // Second ingest (identical) -> idempotent
      const second = await persistIngestedFiles(client.db, repo.id, [fileA, fileB], storeDir);
      expect(second.upsertedCount).toBe(2);
      expect(second.addedPaths).toEqual([]);
      expect(second.changedPaths).toEqual([]);
      expect(second.unchangedPaths).toEqual(['src/a.ts', 'src/b.test.ts']);
      expect(second.removedPaths).toEqual([]);

      const dbRowsAfterSecond = await getFilesByRepo(client.db, repo.id);
      expect(dbRowsAfterSecond).toHaveLength(2);

      // Third ingest: fileA modified, fileB removed, fileC added
      const fileAModified = makeWalkedFile('src/a.ts', 'export const a = 42;\n');
      const fileC = makeWalkedFile('app/main.py', 'print("hi")\n');
      const third = await persistIngestedFiles(
        client.db,
        repo.id,
        [fileAModified, fileC],
        storeDir,
      );

      expect(third.addedPaths).toEqual(['app/main.py']);
      expect(third.changedPaths).toEqual(['src/a.ts']);
      expect(third.removedPaths).toEqual(['src/b.test.ts']);

      const dbRowsAfterThird = await getFilesByRepo(client.db, repo.id);
      expect(dbRowsAfterThird).toHaveLength(2);
      const rowA = dbRowsAfterThird.find((r) => r.path === 'src/a.ts');
      expect(rowA?.contentHash).toBe(fileAModified.contentHash);
      expect(rowA?.language).toBe('typescript');

      // Content store serves both old and new hashes independently of clone dir
      expect(await readFromContentStore(storeDir, fileAModified.contentHash)).toBe(
        'export const a = 42;\n',
      );
      expect(await readFromContentStore(storeDir, fileC.contentHash)).toBe('print("hi")\n');
    } finally {
      await client.close();
    }
  });

  it('rejects invalid or missing content-store hashes with ContentStoreError', async () => {
    const storeDir = await makeStoreDir();
    await expect(readFromContentStore(storeDir, '../etc/passwd')).rejects.toBeInstanceOf(
      ContentStoreError,
    );
    await expect(readFromContentStore(storeDir, 'f'.repeat(64))).rejects.toBeInstanceOf(
      ContentStoreError,
    );
  });
});
