import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { symbols } from '../db/schema.js';
import { persistIngestedFiles } from '../ingestion/persist-files.js';
import { parseFilesBatch } from './orchestrator.js';
import { checkSymbolInvariants, persistParsedRepoFiles } from './persist-symbols.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

describe('persistParsedRepoFiles and invariants', () => {
  let dbClient: DatabaseClient;
  let tempRoot: string;

  beforeAll(async () => {
    const dbUrl = loadConfig().testDatabaseUrl;
    if (!dbUrl) {
      throw new Error('TEST_DATABASE_URL must be set');
    }
    dbClient = createDb(dbUrl);
    await resetTestDatabase(dbUrl);
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codetour-parse-persist-'));
  });

  beforeEach(async () => {
    const dbUrl = loadConfig().testDatabaseUrl;
    if (!dbUrl) {
      throw new Error('TEST_DATABASE_URL must be set');
    }
    await resetTestDatabase(dbUrl);
  });

  afterAll(async () => {
    await dbClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('persists symbols idempotently and skips unchanged files on second run', async () => {
    const repoDir = path.join(tempRoot, 'repo');
    const storeDir = path.join(tempRoot, 'content-store');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    const source = [
      'export class Greeter {',
      '  hello(name: string) {',
      '    return `hi ${name}`;',
      '  }',
      '}',
    ].join('\n');
    const absFile = path.join(repoDir, 'src/app.ts');
    fs.writeFileSync(absFile, source);

    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/parse-persist',
      owner: 'example',
      name: 'parse-persist',
      status: 'cloning',
    });

    await persistIngestedFiles(
      dbClient.db,
      repo.id,
      [
        {
          relativePath: 'src/app.ts',
          absolutePath: absFile,
          sizeBytes: Buffer.byteLength(source, 'utf8'),
          lineCount: 5,
          contentHash: crypto.createHash('sha256').update(source).digest('hex'),
          content: source,
        },
      ],
      storeDir,
    );

    const first = await persistParsedRepoFiles({
      db: dbClient.db,
      repoId: repo.id,
      contentStoreDir: storeDir,
    });
    expect(first.parsedFiles).toBe(1);
    expect(first.skippedUnchanged).toBe(0);
    expect(first.symbolsInserted).toBe(2);

    const second = await persistParsedRepoFiles({
      db: dbClient.db,
      repoId: repo.id,
      contentStoreDir: storeDir,
    });
    expect(second.parsedFiles).toBe(0);
    expect(second.skippedUnchanged).toBe(1);
    expect(second.symbolsInserted).toBe(0);

    const rows = await dbClient.db.select().from(symbols);
    expect(rows).toHaveLength(2);
    const parent = rows.find((r) => r.qualifiedName === 'Greeter');
    const child = rows.find((r) => r.qualifiedName === 'Greeter.hello');
    expect(parent).toBeDefined();
    expect(child?.parentSymbolId).toBe(parent?.id);
    expect(
      (
        await dbClient.db
          .select()
          .from(symbols)
          .where(eq(symbols.parentSymbolId, parent?.id ?? ''))
      ).length,
    ).toBe(1);
  });

  it('satisfies range, sibling-overlap, and parent-containment invariants across all fixtures', async () => {
    const fixtureNames = ['ts-basic', 'ts-express', 'next-app', 'py-basic', 'py-fastapi'];

    for (const fixtureName of fixtureNames) {
      const fixtureDir = path.join(FIXTURES_DIR, fixtureName);
      const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8')) as {
        files: Record<string, { language: string }>;
      };

      const inputs = Object.entries(golden.files).map(([relPath, spec]) => ({
        path: relPath,
        language: spec.language,
        source: fs.readFileSync(path.join(fixtureDir, relPath), 'utf8'),
      }));

      const summary = await parseFilesBatch({ files: inputs });
      expect(summary.counts.failed).toBe(0);

      for (const outcome of summary.outcomes) {
        const input = inputs.find((i) => i.path === outcome.path);
        const lineCount = input?.source.split(/\r?\n/).length ?? 0;
        const violations = checkSymbolInvariants(outcome.symbols, lineCount);
        expect(violations).toEqual([]);
      }
    }
  });
});
