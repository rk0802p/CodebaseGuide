import type Parser from 'web-tree-sitter';
import type { InsertEdgeInput } from '../db/repositories.js';
import type { ParsedImport, SupportedParseLanguage } from '../parsing/types.js';
import type { SymbolNodeInput } from './call-resolver.js';
import type { ImportResolver } from './import-resolver.js';

export type InheritanceKind = 'extends' | 'implements';

export interface ParsedInheritanceRelation {
  childName: string;
  baseName: string;
  kind: InheritanceKind;
  line: number;
}

export interface UnresolvedBaseRecord {
  filePath: string;
  childQualifiedName: string;
  baseName: string;
  kind: InheritanceKind;
  line: number;
  externalPackage?: string;
}

export interface FileInheritanceInput {
  fileId: string;
  repoId: string;
  path: string;
  language: SupportedParseLanguage;
  relations: ParsedInheritanceRelation[];
  symbols: SymbolNodeInput[];
  imports: ParsedImport[];
}

export interface BuildInheritanceEdgesResult {
  edges: InsertEdgeInput[];
  unresolved: UnresolvedBaseRecord[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function stripGenericArgs(text: string): string {
  const angleIdx = text.indexOf('<');
  const bracketIdx = text.indexOf('[');
  let cut = text.length;
  if (angleIdx !== -1) cut = Math.min(cut, angleIdx);
  if (bracketIdx !== -1) cut = Math.min(cut, bracketIdx);
  return text.slice(0, cut).trim();
}

function extractTsBaseNames(clauseNode: Parser.SyntaxNode): string[] {
  const names: string[] = [];
  for (const child of clauseNode.namedChildren) {
    if (child.type === 'type_arguments' || child.type === 'type_parameters') {
      continue;
    }
    if (child.type === 'expression_with_type_arguments') {
      const expr = child.namedChildren[0];
      if (expr) {
        const cleaned = stripGenericArgs(expr.text);
        if (cleaned) names.push(cleaned);
      }
      continue;
    }
    const cleaned = stripGenericArgs(child.text);
    if (cleaned && cleaned !== 'extends' && cleaned !== 'implements') {
      names.push(cleaned);
    }
  }
  return names;
}

export function extractInheritanceFromAst(
  language: SupportedParseLanguage,
  rootNode: Parser.SyntaxNode,
): ParsedInheritanceRelation[] {
  const relations: ParsedInheritanceRelation[] = [];

  function visit(node: Parser.SyntaxNode): void {
    if (language === 'python') {
      if (node.type === 'class_definition') {
        const nameNode = node.childForFieldName('name');
        const superNode = node.childForFieldName('superclasses');
        if (nameNode && superNode) {
          for (const arg of superNode.namedChildren) {
            if (arg.type === 'keyword_argument') {
              continue;
            }
            const baseName = stripGenericArgs(arg.text);
            if (baseName) {
              relations.push({
                childName: nameNode.text,
                baseName,
                kind: 'extends',
                line: arg.startPosition.row + 1,
              });
            }
          }
        }
      }
    } else {
      if (node.type === 'class_declaration' || node.type === 'class') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          for (const child of node.namedChildren) {
            if (child.type === 'class_heritage') {
              for (const clause of child.namedChildren) {
                if (clause.type === 'extends_clause') {
                  for (const baseName of extractTsBaseNames(clause)) {
                    relations.push({
                      childName: nameNode.text,
                      baseName,
                      kind: 'extends',
                      line: clause.startPosition.row + 1,
                    });
                  }
                } else if (clause.type === 'implements_clause') {
                  for (const baseName of extractTsBaseNames(clause)) {
                    relations.push({
                      childName: nameNode.text,
                      baseName,
                      kind: 'implements',
                      line: clause.startPosition.row + 1,
                    });
                  }
                }
              }
            }
          }
        }
      } else if (node.type === 'interface_declaration') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          for (const child of node.namedChildren) {
            if (child.type === 'extends_type_clause') {
              for (const baseName of extractTsBaseNames(child)) {
                relations.push({
                  childName: nameNode.text,
                  baseName,
                  kind: 'extends',
                  line: child.startPosition.row + 1,
                });
              }
            }
          }
        }
      }
    }

    for (const child of node.namedChildren) {
      visit(child);
    }
  }

  visit(rootNode);
  return relations;
}

export function buildInheritanceEdges(
  repoId: string,
  files: FileInheritanceInput[],
  importResolver: ImportResolver,
): BuildInheritanceEdgesResult {
  const symbolsByFile = new Map<string, SymbolNodeInput[]>();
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
      if (sym.kind === 'class' || sym.kind === 'interface' || sym.kind === 'type') {
        const list = symbolsByName.get(sym.name) ?? [];
        list.push(sym);
        symbolsByName.set(sym.name, list);
      }
    }
  }

  const edges: InsertEdgeInput[] = [];
  const unresolved: UnresolvedBaseRecord[] = [];
  const dedupe = new Set<string>();

  for (const file of sortedFiles) {
    const normPath = normalizePath(file.path);
    const localSyms = symbolsByFile.get(normPath) ?? [];
    const relations = file.relations;

    const importedTargetByName = new Map<
      string,
      { status: 'resolved'; targetPath: string } | { status: 'external'; packageName: string }
    >();

    for (const imp of file.imports) {
      const res = importResolver.resolve(normPath, file.language, imp);
      if (res.status === 'resolved') {
        for (const name of imp.importedNames) {
          importedTargetByName.set(name, {
            status: 'resolved',
            targetPath: normalizePath(res.targetPath),
          });
        }
      } else if (res.status === 'external') {
        for (const name of imp.importedNames) {
          importedTargetByName.set(name, {
            status: 'external',
            packageName: res.packageName,
          });
        }
      }
    }

    for (const rel of relations) {
      const childSym = localSyms.find(
        (s) => s.name === rel.childName && (s.kind === 'class' || s.kind === 'interface'),
      );
      if (!childSym) {
        continue;
      }

      const dotIdx = rel.baseName.lastIndexOf('.');
      const baseSimpleName = dotIdx === -1 ? rel.baseName : rel.baseName.slice(dotIdx + 1);
      const baseNamespace = dotIdx === -1 ? null : rel.baseName.slice(0, dotIdx);

      let targetSym: SymbolNodeInput | undefined;
      let confidence = 1.0;
      let method = 'same_scope';

      // 1. Same file
      targetSym = localSyms.find(
        (s) =>
          s.name === baseSimpleName &&
          (s.kind === 'class' || s.kind === 'interface' || s.kind === 'type'),
      );

      // 2. Imported symbol
      if (!targetSym) {
        const lookupKey = baseNamespace ?? baseSimpleName;
        const impInfo = importedTargetByName.get(lookupKey);
        if (impInfo?.status === 'resolved') {
          const targetFileSyms = symbolsByFile.get(impInfo.targetPath) ?? [];
          targetSym = targetFileSyms.find(
            (s) =>
              s.name === baseSimpleName &&
              (s.kind === 'class' || s.kind === 'interface' || s.kind === 'type'),
          );
          if (targetSym) {
            confidence = 0.95;
            method = 'imported_symbol';
          }
        } else if (impInfo?.status === 'external') {
          unresolved.push({
            filePath: normPath,
            childQualifiedName: childSym.qualifiedName,
            baseName: rel.baseName,
            kind: rel.kind,
            line: rel.line,
            externalPackage: impInfo.packageName,
          });
          continue;
        }
      }

      // 3. Unique global fallback
      if (!targetSym) {
        const candidates = symbolsByName.get(baseSimpleName) ?? [];
        if (candidates.length === 1 && candidates[0]) {
          targetSym = candidates[0];
          confidence = 0.4;
          method = 'name_fallback';
        }
      }

      if (!targetSym) {
        unresolved.push({
          filePath: normPath,
          childQualifiedName: childSym.qualifiedName,
          baseName: rel.baseName,
          kind: rel.kind,
          line: rel.line,
        });
        continue;
      }

      const dedupeKey = `${childSym.symbolId}|${targetSym.symbolId}|${rel.kind}`;
      if (dedupe.has(dedupeKey)) {
        continue;
      }
      dedupe.add(dedupeKey);

      edges.push({
        repoId,
        srcType: 'symbol',
        srcId: childSym.symbolId,
        dstType: 'symbol',
        dstId: targetSym.symbolId,
        kind: rel.kind,
        confidence,
        meta: {
          method,
          line: rel.line,
          baseName: rel.baseName,
        },
      });
    }
  }

  return { edges, unresolved };
}
