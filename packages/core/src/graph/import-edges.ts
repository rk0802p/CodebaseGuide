import type { InsertEdgeInput } from '../db/repositories.js';
import type { ParsedImport, SupportedParseLanguage } from '../parsing/types.js';
import type { ImportResolver } from './import-resolver.js';

export interface FileImportsInput {
  fileId: string;
  path: string;
  language: SupportedParseLanguage;
  imports: ParsedImport[];
}

export interface UnresolvedImportRecord {
  filePath: string;
  specifier: string;
  line: number;
  reason: string;
}

export interface BuildImportEdgesResult {
  edges: InsertEdgeInput[];
  unresolved: UnresolvedImportRecord[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Builds deterministic `imports` edges (`file -> file` and `file -> external`)
 * from parsed imports and an ImportResolver.
 * Linear pass over files ensures cyclic imports are represented without recursion or loops.
 */
export function buildImportEdges(
  repoId: string,
  files: FileImportsInput[],
  resolver: ImportResolver,
): BuildImportEdgesResult {
  const pathToFileId = new Map<string, string>();
  for (const file of files) {
    pathToFileId.set(normalizePath(file.path), file.fileId);
  }

  const sortedFiles = [...files].sort((a, b) =>
    normalizePath(a.path).localeCompare(normalizePath(b.path)),
  );

  // Dedupe key: `${srcId}|${dstType}|${dstId}|${typeOnly}`
  const edgeMap = new Map<string, InsertEdgeInput>();
  const unresolved: UnresolvedImportRecord[] = [];

  for (const file of sortedFiles) {
    const fromPath = normalizePath(file.path);
    const sortedImports = [...file.imports].sort(
      (a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier),
    );

    for (const imp of sortedImports) {
      const resolution = resolver.resolve(fromPath, file.language, imp);

      if (resolution.status === 'unresolved') {
        unresolved.push({
          filePath: fromPath,
          specifier: imp.specifier,
          line: imp.line,
          reason: resolution.reason,
        });
        continue;
      }

      let dstType: 'file' | 'external';
      let dstId: string;
      let confidence: number;
      let meta: Record<string, unknown>;

      if (resolution.status === 'resolved') {
        const targetId = pathToFileId.get(normalizePath(resolution.targetPath));
        if (!targetId) {
          unresolved.push({
            filePath: fromPath,
            specifier: imp.specifier,
            line: imp.line,
            reason: 'resolved_target_missing_from_file_index',
          });
          continue;
        }
        dstType = 'file';
        dstId = targetId;
        confidence = resolution.ambiguous ? 0.9 : resolution.confidence;
        meta = {
          specifier: imp.specifier,
          targetPath: resolution.targetPath,
          method: resolution.method,
          line: imp.line,
          typeOnly: imp.typeOnly,
          kind: imp.kind,
          importedNames: [...imp.importedNames],
          ambiguous: resolution.ambiguous,
          ...(resolution.candidates ? { candidates: resolution.candidates } : {}),
        };
      } else {
        dstType = 'external';
        dstId = `ext:${resolution.packageName}`;
        confidence = 1.0;
        meta = {
          specifier: imp.specifier,
          packageName: resolution.packageName,
          line: imp.line,
          typeOnly: imp.typeOnly,
          kind: imp.kind,
          importedNames: [...imp.importedNames],
        };
      }

      const dedupeKey = `${file.fileId}|${dstType}|${dstId}|${String(imp.typeOnly)}`;
      const existing = edgeMap.get(dedupeKey);
      if (existing) {
        const prevNames = Array.isArray(existing.meta.importedNames)
          ? (existing.meta.importedNames as string[])
          : [];
        const mergedNames = Array.from(new Set([...prevNames, ...imp.importedNames])).sort();
        existing.meta = {
          ...existing.meta,
          importedNames: mergedNames,
        };
        continue;
      }

      edgeMap.set(dedupeKey, {
        repoId,
        srcType: 'file',
        srcId: file.fileId,
        dstType,
        dstId,
        kind: 'imports',
        confidence,
        meta,
      });
    }
  }

  return {
    edges: Array.from(edgeMap.values()),
    unresolved,
  };
}
