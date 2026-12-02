import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectLanguage } from '../ingestion/language-detect.js';
import { parseFile } from '../parsing/registry.js';
import type { SupportedParseLanguage } from '../parsing/types.js';
import { normalizeParseLanguage } from '../parsing/types.js';
import { type FileCallsInput, type SymbolNodeInput, resolveCalls } from './call-resolver.js';
import { ImportResolver } from './import-resolver.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

async function buildFixtureCallInputs(
  fixtureName: string,
  relPaths: string[],
): Promise<FileCallsInput[]> {
  const inputs: FileCallsInput[] = [];
  for (const relPath of relPaths) {
    const absPath = join(REPO_ROOT, 'fixtures', fixtureName, relPath);
    const source = await readFile(absPath, 'utf8');
    const detected = detectLanguage(relPath, source);
    const lang = normalizeParseLanguage(detected) as SupportedParseLanguage;
    const parsed = await parseFile({ filePath: relPath, language: lang, source });
    if (parsed.status !== 'ok' && parsed.status !== 'partial') {
      throw new Error(`Unexpected parse status for ${relPath}`);
    }
    const symbols: SymbolNodeInput[] = parsed.symbols.map((s) => ({
      symbolId: `${relPath}::${s.qualifiedName}`,
      fileId: relPath,
      filePath: relPath,
      name: s.name,
      qualifiedName: s.qualifiedName,
      kind: s.kind,
      parentQualifiedName: s.parentQualifiedName,
      exported: s.exported,
    }));
    inputs.push({
      fileId: relPath,
      path: relPath,
      language: lang,
      symbols,
      imports: parsed.imports,
      calls: parsed.calls,
    });
  }
  return inputs;
}

describe('call-resolver', () => {
  it('resolves calls in priority order: same_scope > imported_symbol > member_instance > name_fallback', () => {
    const files: FileCallsInput[] = [
      {
        fileId: 'f-a',
        path: 'src/a.ts',
        language: 'ts',
        symbols: [
          {
            symbolId: 'sym:a:helper',
            fileId: 'f-a',
            filePath: 'src/a.ts',
            name: 'helper',
            qualifiedName: 'helper',
            kind: 'function',
            exported: false,
          },
          {
            symbolId: 'sym:a:Runner',
            fileId: 'f-a',
            filePath: 'src/a.ts',
            name: 'Runner',
            qualifiedName: 'Runner',
            kind: 'class',
            exported: true,
          },
          {
            symbolId: 'sym:a:Runner.step',
            fileId: 'f-a',
            filePath: 'src/a.ts',
            name: 'step',
            qualifiedName: 'Runner.step',
            kind: 'method',
            parentQualifiedName: 'Runner',
            exported: false,
          },
          {
            symbolId: 'sym:a:Runner.run',
            fileId: 'f-a',
            filePath: 'src/a.ts',
            name: 'run',
            qualifiedName: 'Runner.run',
            kind: 'method',
            parentQualifiedName: 'Runner',
            exported: false,
          },
        ],
        imports: [
          {
            specifier: './b',
            importedNames: ['importedFn', 'Repo'],
            typeOnly: false,
            kind: 'esm',
            line: 1,
          },
        ],
        calls: [
          {
            callee: 'this.step',
            enclosingQualifiedName: 'Runner.run',
            line: 10,
            callKind: 'member',
          },
          {
            callee: 'helper',
            enclosingQualifiedName: 'Runner.run',
            line: 11,
            callKind: 'call',
          },
          {
            callee: 'importedFn',
            enclosingQualifiedName: 'Runner.run',
            line: 12,
            callKind: 'call',
          },
          {
            callee: 'repo.save',
            enclosingQualifiedName: 'Runner.run',
            line: 13,
            callKind: 'member',
          },
          {
            callee: 'unimportedUnique',
            enclosingQualifiedName: 'Runner.run',
            line: 14,
            callKind: 'call',
          },
        ],
      },
      {
        fileId: 'f-b',
        path: 'src/b.ts',
        language: 'ts',
        symbols: [
          {
            symbolId: 'sym:b:importedFn',
            fileId: 'f-b',
            filePath: 'src/b.ts',
            name: 'importedFn',
            qualifiedName: 'importedFn',
            kind: 'function',
            exported: true,
          },
          {
            symbolId: 'sym:b:Repo',
            fileId: 'f-b',
            filePath: 'src/b.ts',
            name: 'Repo',
            qualifiedName: 'Repo',
            kind: 'class',
            exported: true,
          },
          {
            symbolId: 'sym:b:Repo.save',
            fileId: 'f-b',
            filePath: 'src/b.ts',
            name: 'save',
            qualifiedName: 'Repo.save',
            kind: 'method',
            parentQualifiedName: 'Repo',
            exported: false,
          },
        ],
        imports: [],
        calls: [],
      },
      {
        fileId: 'f-c',
        path: 'src/c.ts',
        language: 'ts',
        symbols: [
          {
            symbolId: 'sym:c:unimportedUnique',
            fileId: 'f-c',
            filePath: 'src/c.ts',
            name: 'unimportedUnique',
            qualifiedName: 'unimportedUnique',
            kind: 'function',
            exported: true,
          },
        ],
        imports: [],
        calls: [],
      },
    ];

    const resolver = new ImportResolver({
      repoFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
    });
    const edges = resolveCalls(files, resolver);

    expect(edges).toHaveLength(5);
    expect(
      edges.map((e) => ({ dst: e.dstId, method: e.method, confidence: e.confidence })),
    ).toEqual([
      { dst: 'sym:a:Runner.step', method: 'same_scope', confidence: 1.0 },
      { dst: 'sym:a:helper', method: 'same_scope', confidence: 1.0 },
      { dst: 'sym:b:importedFn', method: 'imported_symbol', confidence: 0.95 },
      { dst: 'sym:b:Repo.save', method: 'member_instance', confidence: 0.75 },
      { dst: 'sym:c:unimportedUnique', method: 'name_fallback', confidence: 0.35 },
    ]);

    // Verify confidence ordering invariant
    for (let i = 0; i < edges.length - 1; i++) {
      const curr = edges[i];
      const next = edges[i + 1];
      if (curr && next) {
        expect(curr.confidence).toBeGreaterThanOrEqual(next.confidence);
      }
    }
  });

  it('caps ambiguous multi-candidate fallback edges at N with low confidence <= 0.4', () => {
    const candidateFiles: FileCallsInput[] = Array.from({ length: 6 }, (_, i) => ({
      fileId: `f-${i}`,
      path: `src/mod${i}.ts`,
      language: 'ts',
      symbols: [
        {
          symbolId: `sym:mod${i}:process`,
          fileId: `f-${i}`,
          filePath: `src/mod${i}.ts`,
          name: 'process',
          qualifiedName: 'process',
          kind: 'function',
          exported: true,
        },
      ],
      imports: [],
      calls: [],
    }));

    const callerFile: FileCallsInput = {
      fileId: 'f-main',
      path: 'src/main.ts',
      language: 'ts',
      symbols: [
        {
          symbolId: 'sym:main:boot',
          fileId: 'f-main',
          filePath: 'src/main.ts',
          name: 'boot',
          qualifiedName: 'boot',
          kind: 'function',
          exported: true,
        },
      ],
      imports: [],
      calls: [
        {
          callee: 'process',
          enclosingQualifiedName: 'boot',
          line: 2,
          callKind: 'call',
        },
      ],
    };

    const allFiles = [callerFile, ...candidateFiles];
    const resolver = new ImportResolver({ repoFiles: allFiles.map((f) => f.path) });
    const edges = resolveCalls(allFiles, resolver, { maxFallbackCandidates: 3 });

    expect(edges).toHaveLength(3);
    for (const edge of edges) {
      expect(edge.method).toBe('name_fallback');
      expect(edge.confidence).toBeLessThanOrEqual(0.4);
      expect(edge.ambiguous).toBe(true);
      expect(edge.candidateCount).toBe(6);
    }
  });

  it('resolves golden call edges on py-basic fixture', async () => {
    const pyFiles = await buildFixtureCallInputs('py-basic', [
      'pkg/__init__.py',
      'pkg/models.py',
      'pkg/runner.py',
    ]);
    const resolver = new ImportResolver({ repoFiles: pyFiles.map((f) => f.path) });
    const edges = resolveCalls(pyFiles, resolver);

    expect(
      edges.map((e) => ({
        src: e.srcId,
        dst: e.dstId,
        method: e.method,
        confidence: e.confidence,
      })),
    ).toEqual([
      {
        src: 'pkg/runner.py::run_task',
        dst: 'pkg/runner.py::_format',
        method: 'same_scope',
        confidence: 1.0,
      },
      {
        src: 'pkg/runner.py::run_task',
        dst: 'pkg/models.py::Task.label',
        method: 'member_instance',
        confidence: 0.75,
      },
    ]);
  });
});
