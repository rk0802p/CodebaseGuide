import { posix as path } from 'node:path';
import type { InsertEdgeInput } from '../db/repositories.js';
import type { ParsedImport, SupportedParseLanguage } from '../parsing/types.js';
import type { SymbolNodeInput } from './call-resolver.js';
import type { ImportResolver } from './import-resolver.js';

export interface FileTestLinkInput {
  fileId: string;
  path: string;
  language: SupportedParseLanguage;
  isTest: boolean;
  imports: ParsedImport[];
  symbols?: SymbolNodeInput[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function extractTestStem(filePath: string): string | null {
  const base = path.basename(normalizePath(filePath));
  // TS/JS: foo.test.ts, foo.spec.tsx, foo.e2e.test.js -> foo
  const tsMatch = base.match(/^(.+?)\.(test|spec)\.[^.]+$/i);
  if (tsMatch?.[1]) {
    return tsMatch[1].toLowerCase();
  }
  // Python: test_foo.py or foo_test.py -> foo
  const pyPrefix = base.match(/^test_(.+)\.py$/i);
  if (pyPrefix?.[1]) {
    return pyPrefix[1].toLowerCase();
  }
  const pySuffix = base.match(/^(.+)_test\.py$/i);
  if (pySuffix?.[1]) {
    return pySuffix[1].toLowerCase();
  }
  return null;
}

function extractCodeStem(filePath: string): string {
  const base = path.basename(normalizePath(filePath));
  const ext = path.extname(base);
  return (ext ? base.slice(0, -ext.length) : base).toLowerCase();
}

/**
 * Builds `tests` edges linking test files to the non-test files and symbols they import,
 * with a low-confidence naming-heuristic fallback when no direct code imports resolve.
 */
export function buildTestLinks(
  repoId: string,
  files: FileTestLinkInput[],
  resolver: ImportResolver,
): InsertEdgeInput[] {
  const sortedFiles = [...files].sort((a, b) =>
    normalizePath(a.path).localeCompare(normalizePath(b.path)),
  );
  const fileByPath = new Map<string, FileTestLinkInput>();
  const codeFilesByStem = new Map<string, FileTestLinkInput[]>();

  for (const f of sortedFiles) {
    const norm = normalizePath(f.path);
    fileByPath.set(norm, f);
    if (!f.isTest) {
      const stem = extractCodeStem(norm);
      const list = codeFilesByStem.get(stem) ?? [];
      list.push(f);
      codeFilesByStem.set(stem, list);
    }
  }

  const edges: InsertEdgeInput[] = [];
  const dedupe = new Set<string>();

  for (const testFile of sortedFiles) {
    if (!testFile.isTest) {
      continue;
    }

    const fromPath = normalizePath(testFile.path);
    let linkedNonTestFiles = 0;

    const sortedImports = [...testFile.imports].sort(
      (a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier),
    );

    for (const imp of sortedImports) {
      const res = resolver.resolve(fromPath, testFile.language, imp);
      if (res.status !== 'resolved') {
        continue;
      }
      const targetPath = normalizePath(res.targetPath);
      const targetFile = fileByPath.get(targetPath);
      if (!targetFile || targetFile.isTest) {
        continue;
      }

      linkedNonTestFiles += 1;
      const fileEdgeKey = `${testFile.fileId}|file|${targetFile.fileId}`;
      if (!dedupe.has(fileEdgeKey)) {
        dedupe.add(fileEdgeKey);
        edges.push({
          repoId,
          srcType: 'file',
          srcId: testFile.fileId,
          dstType: 'file',
          dstId: targetFile.fileId,
          kind: 'tests',
          confidence: res.ambiguous ? 0.9 : 1.0,
          meta: {
            method: 'import',
            specifier: imp.specifier,
            targetPath,
          },
        });
      }

      if (targetFile.symbols && imp.importedNames.length > 0) {
        for (const importedName of imp.importedNames) {
          const sym = targetFile.symbols.find((s) => s.name === importedName);
          if (!sym) continue;
          const symEdgeKey = `${testFile.fileId}|symbol|${sym.symbolId}`;
          if (!dedupe.has(symEdgeKey)) {
            dedupe.add(symEdgeKey);
            edges.push({
              repoId,
              srcType: 'file',
              srcId: testFile.fileId,
              dstType: 'symbol',
              dstId: sym.symbolId,
              kind: 'tests',
              confidence: 0.95,
              meta: {
                method: 'imported_symbol',
                specifier: imp.specifier,
                symbolName: sym.qualifiedName,
              },
            });
          }
        }
      }
    }

    // Naming-heuristic fallback when no non-test code file was resolved via imports
    if (linkedNonTestFiles === 0) {
      const stem = extractTestStem(fromPath);
      if (!stem) {
        continue;
      }
      const candidates = codeFilesByStem.get(stem) ?? [];
      if (candidates.length === 0) {
        continue;
      }
      const capped = candidates.slice(0, 3);
      const confidence = candidates.length === 1 ? 0.35 : 0.25;
      for (const candidate of capped) {
        const edgeKey = `${testFile.fileId}|file|${candidate.fileId}`;
        if (!dedupe.has(edgeKey)) {
          dedupe.add(edgeKey);
          edges.push({
            repoId,
            srcType: 'file',
            srcId: testFile.fileId,
            dstType: 'file',
            dstId: candidate.fileId,
            kind: 'tests',
            confidence,
            meta: {
              method: 'naming_heuristic',
              stem,
              targetPath: normalizePath(candidate.path),
              candidateCount: candidates.length,
            },
          });
        }
      }
    }
  }

  return edges;
}
