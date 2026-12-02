import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectLanguage } from '../ingestion/language-detect.js';
import { parseFile } from '../parsing/registry.js';
import { type SupportedParseLanguage, normalizeParseLanguage } from '../parsing/types.js';
import { type FileImportsInput, buildImportEdges } from './import-edges.js';
import { ImportResolver } from './import-resolver.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

async function parseFixtureFiles(
  fixtureName: string,
  relPaths: string[],
): Promise<FileImportsInput[]> {
  const results: FileImportsInput[] = [];
  for (const relPath of relPaths) {
    const absPath = join(REPO_ROOT, 'fixtures', fixtureName, relPath);
    const source = await readFile(absPath, 'utf8');
    const detected = detectLanguage(relPath, source);
    const lang = normalizeParseLanguage(detected) as SupportedParseLanguage;
    const parsed = await parseFile({ filePath: relPath, language: lang, source });
    if (parsed.status !== 'ok' && parsed.status !== 'partial') {
      throw new Error(`Unexpected parse status for ${relPath}: ${parsed.status}`);
    }
    results.push({
      fileId: relPath,
      path: relPath,
      language: lang,
      imports: parsed.imports,
    });
  }
  return results;
}

describe('buildImportEdges', () => {
  it('produces golden import edge sets for ts-basic, ts-express, next-app, py-basic, and py-fastapi', async () => {
    // 1. ts-basic
    const tsBasicFiles = await parseFixtureFiles('ts-basic', [
      'src/index.ts',
      'src/types.ts',
      'src/user-service.ts',
    ]);
    const tsBasicRes = buildImportEdges(
      'repo-1',
      tsBasicFiles,
      new ImportResolver({ repoFiles: tsBasicFiles.map((f) => f.path) }),
    );
    expect(tsBasicRes.unresolved).toEqual([]);
    expect(
      tsBasicRes.edges.map((e) => ({
        src: e.srcId,
        dstType: e.dstType,
        dst: e.dstId,
        typeOnly: e.meta.typeOnly,
        confidence: e.confidence,
      })),
    ).toEqual([
      {
        src: 'src/index.ts',
        dstType: 'file',
        dst: 'src/types.ts',
        typeOnly: false,
        confidence: 1,
      },
      {
        src: 'src/index.ts',
        dstType: 'file',
        dst: 'src/user-service.ts',
        typeOnly: false,
        confidence: 1,
      },
      {
        src: 'src/user-service.ts',
        dstType: 'file',
        dst: 'src/types.ts',
        typeOnly: false,
        confidence: 1,
      },
    ]);

    // 2. ts-express
    const tsExpressFiles = await parseFixtureFiles('ts-express', [
      'src/app.ts',
      'src/routes/health.ts',
    ]);
    const tsExpressRes = buildImportEdges(
      'repo-2',
      tsExpressFiles,
      new ImportResolver({ repoFiles: tsExpressFiles.map((f) => f.path) }),
    );
    expect(tsExpressRes.unresolved).toEqual([]);
    expect(
      tsExpressRes.edges.map((e) => ({
        src: e.srcId,
        dstType: e.dstType,
        dst: e.dstId,
        typeOnly: e.meta.typeOnly,
      })),
    ).toEqual([
      { src: 'src/app.ts', dstType: 'external', dst: 'ext:express', typeOnly: false },
      { src: 'src/app.ts', dstType: 'file', dst: 'src/routes/health.ts', typeOnly: false },
    ]);

    // 3. next-app
    const nextAppFiles = await parseFixtureFiles('next-app', [
      'src/app/page.tsx',
      'src/components/UserBadge.tsx',
    ]);
    const nextAppRes = buildImportEdges(
      'repo-3',
      nextAppFiles,
      new ImportResolver({ repoFiles: nextAppFiles.map((f) => f.path) }),
    );
    expect(nextAppRes.unresolved).toEqual([]);
    expect(
      nextAppRes.edges.map((e) => ({
        src: e.srcId,
        dstType: e.dstType,
        dst: e.dstId,
        typeOnly: e.meta.typeOnly,
      })),
    ).toEqual([
      {
        src: 'src/app/page.tsx',
        dstType: 'file',
        dst: 'src/components/UserBadge.tsx',
        typeOnly: false,
      },
    ]);

    // 4. py-basic
    const pyBasicFiles = await parseFixtureFiles('py-basic', [
      'pkg/__init__.py',
      'pkg/models.py',
      'pkg/runner.py',
    ]);
    const pyBasicRes = buildImportEdges(
      'repo-4',
      pyBasicFiles,
      new ImportResolver({ repoFiles: pyBasicFiles.map((f) => f.path) }),
    );
    expect(pyBasicRes.unresolved).toEqual([]);
    expect(
      pyBasicRes.edges.map((e) => ({
        src: e.srcId,
        dstType: e.dstType,
        dst: e.dstId,
      })),
    ).toEqual([
      { src: 'pkg/__init__.py', dstType: 'file', dst: 'pkg/models.py' },
      { src: 'pkg/models.py', dstType: 'external', dst: 'ext:dataclasses' },
      { src: 'pkg/runner.py', dstType: 'external', dst: 'ext:os' },
      { src: 'pkg/runner.py', dstType: 'file', dst: 'pkg/models.py' },
    ]);

    // 5. py-fastapi
    const pyFastApiFiles = await parseFixtureFiles('py-fastapi', ['app/main.py']);
    const pyFastApiRes = buildImportEdges(
      'repo-5',
      pyFastApiFiles,
      new ImportResolver({ repoFiles: pyFastApiFiles.map((f) => f.path) }),
    );
    expect(pyFastApiRes.unresolved).toEqual([]);
    expect(
      pyFastApiRes.edges.map((e) => ({
        src: e.srcId,
        dstType: e.dstType,
        dst: e.dstId,
      })),
    ).toEqual([{ src: 'app/main.py', dstType: 'external', dst: 'ext:fastapi' }]);
  });

  it('represents cyclic imports without infinite loops and flags type-only imports in meta', () => {
    const files: FileImportsInput[] = [
      {
        fileId: 'f-a',
        path: 'src/a.ts',
        language: 'ts',
        imports: [
          {
            specifier: './b',
            importedNames: ['fromB'],
            typeOnly: false,
            kind: 'esm',
            line: 1,
          },
          {
            specifier: './b',
            importedNames: ['TypeB'],
            typeOnly: true,
            kind: 'esm',
            line: 2,
          },
        ],
      },
      {
        fileId: 'f-b',
        path: 'src/b.ts',
        language: 'ts',
        imports: [
          {
            specifier: './a',
            importedNames: ['fromA'],
            typeOnly: false,
            kind: 'esm',
            line: 1,
          },
        ],
      },
    ];

    const resolver = new ImportResolver({ repoFiles: ['src/a.ts', 'src/b.ts'] });
    const res = buildImportEdges('repo-cycle', files, resolver);

    expect(res.unresolved).toEqual([]);
    expect(res.edges).toHaveLength(3);
    expect(res.edges[0]).toMatchObject({
      srcType: 'file',
      srcId: 'f-a',
      dstType: 'file',
      dstId: 'f-b',
      kind: 'imports',
      confidence: 1.0,
      meta: { typeOnly: false, importedNames: ['fromB'] },
    });
    expect(res.edges[1]).toMatchObject({
      srcType: 'file',
      srcId: 'f-a',
      dstType: 'file',
      dstId: 'f-b',
      kind: 'imports',
      confidence: 1.0,
      meta: { typeOnly: true, importedNames: ['TypeB'] },
    });
    expect(res.edges[2]).toMatchObject({
      srcType: 'file',
      srcId: 'f-b',
      dstType: 'file',
      dstId: 'f-a',
      kind: 'imports',
      confidence: 1.0,
      meta: { typeOnly: false, importedNames: ['fromA'] },
    });
  });
});
