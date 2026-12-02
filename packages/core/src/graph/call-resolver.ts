import type {
  ParsedCall,
  ParsedImport,
  ParsedSymbol,
  SupportedParseLanguage,
} from '../parsing/types.js';
import type { ImportResolver } from './import-resolver.js';

export type CallResolutionMethod =
  | 'same_scope'
  | 'imported_symbol'
  | 'member_instance'
  | 'name_fallback';

export interface SymbolNodeInput {
  symbolId: string;
  fileId: string;
  filePath: string;
  name: string;
  qualifiedName: string;
  kind: ParsedSymbol['kind'];
  parentQualifiedName?: string | undefined;
  exported: boolean;
}

export interface FileCallsInput {
  fileId: string;
  path: string;
  language: SupportedParseLanguage;
  symbols: SymbolNodeInput[];
  imports: ParsedImport[];
  calls: ParsedCall[];
}

export interface ResolvedCallEdge {
  srcType: 'symbol';
  srcId: string;
  dstType: 'symbol';
  dstId: string;
  confidence: number;
  method: CallResolutionMethod;
  line: number;
  callee: string;
  callKind: ParsedCall['callKind'];
  ambiguous: boolean;
  candidateCount: number;
}

export interface ResolveCallsOptions {
  maxFallbackCandidates?: number;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function extractCalleeParts(callee: string): { receiver: string | null; member: string } {
  const dotIdx = callee.lastIndexOf('.');
  if (dotIdx === -1) {
    return { receiver: null, member: callee };
  }
  return {
    receiver: callee.slice(0, dotIdx),
    member: callee.slice(dotIdx + 1),
  };
}

/**
 * Resolves parsed call sites to target symbols using ordered heuristics:
 * 1. Same-scope / same-file symbol (confidence 1.0)
 * 2. Imported symbol via ImportResolver (confidence 0.95 / 0.9)
 * 3. Member on a known class in scope/imported files (confidence 0.75)
 * 4. Global name-match fallback with low confidence (<= 0.4), capped at N candidates.
 */
export function resolveCalls(
  files: FileCallsInput[],
  importResolver: ImportResolver,
  options: ResolveCallsOptions = {},
): ResolvedCallEdge[] {
  const maxFallback = options.maxFallbackCandidates ?? 5;

  const symbolsByFile = new Map<string, SymbolNodeInput[]>();
  const symbolByFileAndQName = new Map<string, SymbolNodeInput>();
  const symbolsByName = new Map<string, SymbolNodeInput[]>();

  const sortedFiles = [...files].sort((a, b) =>
    normalizePath(a.path).localeCompare(normalizePath(b.path)),
  );

  for (const file of sortedFiles) {
    const normPath = normalizePath(file.path);
    const sortedSyms = [...file.symbols].sort((a, b) =>
      a.qualifiedName.localeCompare(b.qualifiedName),
    );
    symbolsByFile.set(normPath, sortedSyms);
    for (const sym of sortedSyms) {
      symbolByFileAndQName.set(`${normPath}::${sym.qualifiedName}`, sym);
      const list = symbolsByName.get(sym.name) ?? [];
      list.push(sym);
      symbolsByName.set(sym.name, list);
    }
  }

  const edges: ResolvedCallEdge[] = [];
  const dedupe = new Set<string>();

  for (const file of sortedFiles) {
    const normPath = normalizePath(file.path);
    const localSymbols = symbolsByFile.get(normPath) ?? [];

    // Pre-resolve imports for this file
    const importedTargetByName = new Map<string, { targetPath: string; exact: boolean }>();
    const importedFilePaths = new Set<string>();

    for (const imp of file.imports) {
      const res = importResolver.resolve(normPath, file.language, imp);
      if (res.status !== 'resolved') {
        continue;
      }
      const targetPath = normalizePath(res.targetPath);
      importedFilePaths.add(targetPath);
      for (const name of imp.importedNames) {
        importedTargetByName.set(name, { targetPath, exact: !res.ambiguous });
      }
    }

    const sortedCalls = [...file.calls].sort(
      (a, b) => a.line - b.line || a.callee.localeCompare(b.callee),
    );

    for (const call of sortedCalls) {
      if (!call.enclosingQualifiedName) {
        continue;
      }
      const caller = symbolByFileAndQName.get(`${normPath}::${call.enclosingQualifiedName}`);
      if (!caller) {
        continue;
      }

      const { receiver, member } = extractCalleeParts(call.callee);
      const resolvedTargets: Array<{
        target: SymbolNodeInput;
        confidence: number;
        method: CallResolutionMethod;
        ambiguous: boolean;
        candidateCount: number;
      }> = [];

      // 1. Same-scope / same-file
      if (receiver === 'this' || receiver === 'self') {
        const classQName = caller.parentQualifiedName ?? caller.qualifiedName;
        const methodTarget = symbolByFileAndQName.get(`${normPath}::${classQName}.${member}`);
        if (methodTarget) {
          resolvedTargets.push({
            target: methodTarget,
            confidence: 1.0,
            method: 'same_scope',
            ambiguous: false,
            candidateCount: 1,
          });
        }
      } else if (receiver === null) {
        const localMatch = localSymbols.find(
          (s) => s.name === member || s.qualifiedName === member,
        );
        if (localMatch) {
          resolvedTargets.push({
            target: localMatch,
            confidence: 1.0,
            method: 'same_scope',
            ambiguous: false,
            candidateCount: 1,
          });
        }
      } else {
        // Explicit Class.method in same file
        const localMember = symbolByFileAndQName.get(`${normPath}::${receiver}.${member}`);
        if (localMember) {
          resolvedTargets.push({
            target: localMember,
            confidence: 1.0,
            method: 'same_scope',
            ambiguous: false,
            candidateCount: 1,
          });
        }
      }

      // 2. Imported symbol (via 6.1)
      if (resolvedTargets.length === 0) {
        if (receiver === null) {
          const impInfo = importedTargetByName.get(member);
          if (impInfo) {
            const targetSyms = symbolsByFile.get(impInfo.targetPath) ?? [];
            const match =
              targetSyms.find((s) => s.name === member && s.exported) ??
              targetSyms.find((s) => s.name === member);
            if (match) {
              resolvedTargets.push({
                target: match,
                confidence: impInfo.exact ? 0.95 : 0.9,
                method: 'imported_symbol',
                ambiguous: false,
                candidateCount: 1,
              });
            }
          }
        } else {
          // e.g. `models.User` or `UserService.addUser` where receiver is imported
          const impInfo = importedTargetByName.get(receiver);
          if (impInfo) {
            const targetSyms = symbolsByFile.get(impInfo.targetPath) ?? [];
            const match =
              targetSyms.find((s) => s.qualifiedName === `${receiver}.${member}`) ??
              targetSyms.find((s) => s.name === member);
            if (match) {
              resolvedTargets.push({
                target: match,
                confidence: 0.9,
                method: 'imported_symbol',
                ambiguous: false,
                candidateCount: 1,
              });
            }
          }
        }
      }

      // 3. Member on a known class in same file or imported files (simple instance heuristic)
      if (
        resolvedTargets.length === 0 &&
        receiver !== null &&
        receiver !== 'this' &&
        receiver !== 'self'
      ) {
        const candidateScopes = [normPath, ...Array.from(importedFilePaths).sort()];
        const methodMatches: SymbolNodeInput[] = [];
        for (const scopePath of candidateScopes) {
          const scopeSyms = symbolsByFile.get(scopePath) ?? [];
          for (const sym of scopeSyms) {
            if (sym.kind === 'method' && sym.name === member) {
              methodMatches.push(sym);
            }
          }
        }
        if (methodMatches.length === 1 && methodMatches[0]) {
          resolvedTargets.push({
            target: methodMatches[0],
            confidence: 0.75,
            method: 'member_instance',
            ambiguous: false,
            candidateCount: 1,
          });
        } else if (methodMatches.length > 1) {
          const capped = methodMatches.slice(0, maxFallback);
          for (const match of capped) {
            resolvedTargets.push({
              target: match,
              confidence: 0.65,
              method: 'member_instance',
              ambiguous: true,
              candidateCount: methodMatches.length,
            });
          }
        }
      }

      // 4. Global name-match fallback (low confidence <= 0.4), capped at N
      if (resolvedTargets.length === 0) {
        const globalMatches = (symbolsByName.get(member) ?? []).filter(
          (s) => s.symbolId !== caller.symbolId,
        );
        if (globalMatches.length === 1 && globalMatches[0]) {
          resolvedTargets.push({
            target: globalMatches[0],
            confidence: 0.35,
            method: 'name_fallback',
            ambiguous: false,
            candidateCount: 1,
          });
        } else if (globalMatches.length > 1) {
          const capped = globalMatches.slice(0, maxFallback);
          for (const match of capped) {
            resolvedTargets.push({
              target: match,
              confidence: 0.25,
              method: 'name_fallback',
              ambiguous: true,
              candidateCount: globalMatches.length,
            });
          }
        }
      }

      for (const item of resolvedTargets) {
        const key = `${caller.symbolId}|${item.target.symbolId}|${item.method}`;
        if (dedupe.has(key)) {
          continue;
        }
        dedupe.add(key);
        edges.push({
          srcType: 'symbol',
          srcId: caller.symbolId,
          dstType: 'symbol',
          dstId: item.target.symbolId,
          confidence: item.confidence,
          method: item.method,
          line: call.line,
          callee: call.callee,
          callKind: call.callKind,
          ambiguous: item.ambiguous,
          candidateCount: item.candidateCount,
        });
      }
    }
  }

  return edges;
}
