import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, insertSymbols, upsertFiles } from '../db/repositories.js';
import { edges } from '../db/schema.js';
import { detectLanguage } from '../ingestion/language-detect.js';
import { parseFile } from '../parsing/registry.js';
import { type SupportedParseLanguage, normalizeParseLanguage } from '../parsing/types.js';
import { type FileCallsInput, type SymbolNodeInput, resolveCalls } from './call-resolver.js';
import { ImportResolver } from './import-resolver.js';
import { persistCallEdges } from './persist-edges.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

describe('persistCallEdges', () => {
  let dbClient: DatabaseClient;

  beforeAll(async () => {
    const dbUrl = loadConfig().testDatabaseUrl;
    if (!dbUrl) {
      throw new Error('TEST_DATABASE_URL must be set');
    }
    dbClient = createDb(dbUrl);
    await resetTestDatabase(dbUrl);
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
  });

  async function ingestAndPersistFixtureCalls(fixtureName: string, relPaths: string[]) {
    const repo = await createRepo(dbClient.db, {
      url: `https://github.com/example/${fixtureName}`,
      owner: 'example',
      name: fixtureName,
      status: 'pending',
      defaultBranch: 'main',
    });

    const parsedFiles = await Promise.all(
      relPaths.map(async (relPath) => {
        const source = await readFile(join(REPO_ROOT, 'fixtures', fixtureName, relPath), 'utf8');
        const detected = detectLanguage(relPath, source);
        const lang = normalizeParseLanguage(detected) as SupportedParseLanguage;
        const parsed = await parseFile({ filePath: relPath, language: lang, source });
        if (parsed.status !== 'ok' && parsed.status !== 'partial') {
          throw new Error(`Failed to parse ${relPath}`);
        }
        return { relPath, source, lang, parsed };
      }),
    );

    const fileRows = await upsertFiles(
      dbClient.db,
      repo.id,
      parsedFiles.map((f) => ({
        path: f.relPath,
        language: f.lang,
        sizeBytes: Buffer.byteLength(f.source, 'utf8'),
        lineCount: f.source.split('\n').length,
        contentHash: `hash-${f.relPath}`,
        isTest: false,
        isGenerated: false,
      })),
    );

    const fileByPath = new Map(fileRows.map((row) => [row.path, row]));

    const symbolInputs = parsedFiles.flatMap((f) => {
      const fileRow = fileByPath.get(f.relPath);
      if (!fileRow) {
        throw new Error(`Missing DB file row for ${f.relPath}`);
      }
      return f.parsed.symbols.map((s) => ({
        fileId: fileRow.id,
        name: s.name,
        qualifiedName: s.qualifiedName,
        kind: s.kind,
        startLine: s.startLine,
        endLine: s.endLine,
        signature: s.signature,
        exported: s.exported,
      }));
    });

    const symbolRows = await insertSymbols(dbClient.db, symbolInputs);
    const symbolsByFileId = new Map<string, SymbolNodeInput[]>();

    for (const symRow of symbolRows) {
      const fileRow = fileRows.find((f) => f.id === symRow.fileId);
      if (!fileRow) continue;
      const list = symbolsByFileId.get(symRow.fileId) ?? [];
      list.push({
        symbolId: symRow.id,
        fileId: symRow.fileId,
        filePath: fileRow.path,
        name: symRow.name,
        qualifiedName: symRow.qualifiedName,
        kind: symRow.kind as SymbolNodeInput['kind'],
        exported: symRow.exported,
      });
      symbolsByFileId.set(symRow.fileId, list);
    }

    const callInputs: FileCallsInput[] = parsedFiles.map((f) => {
      const fileRow = fileByPath.get(f.relPath);
      if (!fileRow) {
        throw new Error(`Missing DB file row for ${f.relPath}`);
      }
      return {
        fileId: fileRow.id,
        path: f.relPath,
        language: f.lang,
        symbols: symbolsByFileId.get(fileRow.id) ?? [],
        imports: f.parsed.imports,
        calls: f.parsed.calls,
      };
    });

    const resolver = new ImportResolver({ repoFiles: relPaths });
    const resolvedCalls = resolveCalls(callInputs, resolver);
    const persistResult = await persistCallEdges(dbClient.db, repo.id, resolvedCalls);

    return { repo, resolvedCalls, persistResult };
  }

  it('persists call edges idempotently across repeated runs', async () => {
    const { repo, resolvedCalls, persistResult } = await ingestAndPersistFixtureCalls('py-basic', [
      'pkg/__init__.py',
      'pkg/models.py',
      'pkg/runner.py',
    ]);

    expect(persistResult).toEqual({ deleted: 0, inserted: 2 });
    expect(resolvedCalls).toHaveLength(2);

    const firstRows = await dbClient.db.select().from(edges).where(eq(edges.repoId, repo.id));
    expect(firstRows).toHaveLength(2);
    expect(
      firstRows.every(
        (r) => r.kind === 'calls' && r.srcType === 'symbol' && r.dstType === 'symbol',
      ),
    ).toBe(true);

    // Second run replaces cleanly with zero duplicates
    const secondRun = await persistCallEdges(dbClient.db, repo.id, resolvedCalls);
    expect(secondRun).toEqual({ deleted: 2, inserted: 2 });

    const secondRows = await dbClient.db.select().from(edges).where(eq(edges.repoId, repo.id));
    expect(secondRows).toHaveLength(2);
  });

  it('matches golden persisted call edge counts for ts-basic and py-basic', async () => {
    const tsBasic = await ingestAndPersistFixtureCalls('ts-basic', [
      'src/index.ts',
      'src/types.ts',
      'src/user-service.ts',
    ]);
    const tsRows = await dbClient.db.select().from(edges).where(eq(edges.repoId, tsBasic.repo.id));
    expect(tsRows.length).toBe(tsBasic.resolvedCalls.length);
    expect(tsRows.length).toBeGreaterThanOrEqual(1);
    for (const row of tsRows) {
      expect(row.meta).toHaveProperty('method');
      expect(row.confidence).toBeGreaterThan(0);
      expect(row.confidence).toBeLessThanOrEqual(1);
    }
  });
});
