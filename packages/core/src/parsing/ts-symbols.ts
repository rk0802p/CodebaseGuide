import type Parser from 'web-tree-sitter';
import type { ParseContext, ParsedSymbol } from './types.js';

function getLineText(lines: string[], zeroBasedRow: number): string {
  return (lines[zeroBasedRow] ?? '').trim();
}

function isInsideExportStatement(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let curr: Parser.SyntaxNode | null = node.parent;
  while (curr) {
    if (curr.type === 'export_statement') {
      return curr;
    }
    if (curr.type === 'program' || curr.type === 'statement_block' || curr.type === 'class_body') {
      return null;
    }
    curr = curr.parent;
  }
  return null;
}

function findExportedIdentifierNames(root: Parser.SyntaxNode): Set<string> {
  const exported = new Set<string>();
  for (const child of root.namedChildren) {
    if (child.type !== 'export_statement') {
      continue;
    }
    for (const part of child.namedChildren) {
      if (part.type === 'identifier') {
        exported.add(part.text);
      } else if (part.type === 'export_clause') {
        for (const spec of part.namedChildren) {
          if (spec.type === 'export_specifier') {
            const nameNode = spec.childForFieldName('name');
            if (nameNode) {
              exported.add(nameNode.text);
            }
          }
        }
      }
    }
  }
  return exported;
}

function buildSymbol(
  name: string,
  kind: ParsedSymbol['kind'],
  node: Parser.SyntaxNode,
  sigNode: Parser.SyntaxNode,
  exported: boolean,
  lines: string[],
  parentQualifiedName?: string,
): ParsedSymbol {
  const qualifiedName = parentQualifiedName ? `${parentQualifiedName}.${name}` : name;
  const symbol: ParsedSymbol = {
    name,
    qualifiedName,
    kind,
    signature: getLineText(lines, sigNode.startPosition.row),
    startLine: sigNode.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported,
  };
  if (parentQualifiedName !== undefined) {
    symbol.parentQualifiedName = parentQualifiedName;
  }
  return symbol;
}

function extractFromNode(
  node: Parser.SyntaxNode,
  lines: string[],
  exportedIdentifiers: Set<string>,
  parentQualifiedName: string | undefined,
  out: ParsedSymbol[],
): void {
  const exportStmt = isInsideExportStatement(node);
  const sigNode = exportStmt ?? node;

  switch (node.type) {
    case 'function_declaration':
    case 'generator_function_declaration':
    case 'function_signature': {
      const nameNode = node.childForFieldName('name');
      const name = nameNode?.text ?? 'default';
      const exported =
        exportStmt !== null || (!parentQualifiedName && exportedIdentifiers.has(name));
      const sym = buildSymbol(
        name,
        'function',
        node,
        sigNode,
        exported,
        lines,
        parentQualifiedName,
      );
      out.push(sym);
      const body = node.childForFieldName('body');
      if (body) {
        for (const child of body.namedChildren) {
          extractFromNode(child, lines, exportedIdentifiers, sym.qualifiedName, out);
        }
      }
      return;
    }

    case 'class_declaration':
    case 'abstract_class_declaration': {
      const nameNode = node.childForFieldName('name');
      const name = nameNode?.text ?? 'default';
      const exported =
        exportStmt !== null || (!parentQualifiedName && exportedIdentifiers.has(name));
      const sym = buildSymbol(name, 'class', node, sigNode, exported, lines, parentQualifiedName);
      out.push(sym);
      const body = node.childForFieldName('body');
      if (body) {
        for (const member of body.namedChildren) {
          extractFromNode(member, lines, exportedIdentifiers, sym.qualifiedName, out);
        }
      }
      return;
    }

    case 'method_definition': {
      const nameNode = node.childForFieldName('name');
      const name = nameNode?.text;
      if (!name) {
        return;
      }
      const sym = buildSymbol(name, 'method', node, node, false, lines, parentQualifiedName);
      out.push(sym);
      const body = node.childForFieldName('body');
      if (body) {
        for (const child of body.namedChildren) {
          extractFromNode(child, lines, exportedIdentifiers, sym.qualifiedName, out);
        }
      }
      return;
    }

    case 'interface_declaration': {
      const nameNode = node.childForFieldName('name');
      if (!nameNode) {
        return;
      }
      const exported =
        exportStmt !== null || (!parentQualifiedName && exportedIdentifiers.has(nameNode.text));
      out.push(
        buildSymbol(
          nameNode.text,
          'interface',
          node,
          sigNode,
          exported,
          lines,
          parentQualifiedName,
        ),
      );
      return;
    }

    case 'type_alias_declaration': {
      const nameNode = node.childForFieldName('name');
      if (!nameNode) {
        return;
      }
      const exported =
        exportStmt !== null || (!parentQualifiedName && exportedIdentifiers.has(nameNode.text));
      out.push(
        buildSymbol(nameNode.text, 'type', node, sigNode, exported, lines, parentQualifiedName),
      );
      return;
    }

    case 'enum_declaration': {
      const nameNode = node.childForFieldName('name');
      if (!nameNode) {
        return;
      }
      const exported =
        exportStmt !== null || (!parentQualifiedName && exportedIdentifiers.has(nameNode.text));
      out.push(
        buildSymbol(nameNode.text, 'enum', node, sigNode, exported, lines, parentQualifiedName),
      );
      return;
    }

    case 'lexical_declaration':
    case 'variable_declaration': {
      const exported = exportStmt !== null;
      for (const decl of node.namedChildren) {
        if (decl.type !== 'variable_declarator') {
          continue;
        }
        const nameNode = decl.childForFieldName('name');
        const valueNode = decl.childForFieldName('value');
        if (!nameNode || nameNode.type !== 'identifier') {
          continue;
        }
        const name = nameNode.text;
        const isExported = exported || (!parentQualifiedName && exportedIdentifiers.has(name));

        if (
          valueNode &&
          (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression')
        ) {
          const sym = buildSymbol(
            name,
            'function',
            node,
            sigNode,
            isExported,
            lines,
            parentQualifiedName,
          );
          out.push(sym);
          const body = valueNode.childForFieldName('body');
          if (body && body.type === 'statement_block') {
            for (const child of body.namedChildren) {
              extractFromNode(child, lines, exportedIdentifiers, sym.qualifiedName, out);
            }
          }
        } else if (valueNode && valueNode.type === 'class') {
          const sym = buildSymbol(
            name,
            'class',
            node,
            sigNode,
            isExported,
            lines,
            parentQualifiedName,
          );
          out.push(sym);
          const body = valueNode.childForFieldName('body');
          if (body) {
            for (const member of body.namedChildren) {
              extractFromNode(member, lines, exportedIdentifiers, sym.qualifiedName, out);
            }
          }
        } else if (isExported) {
          out.push(buildSymbol(name, 'constant', node, sigNode, true, lines, parentQualifiedName));
        }
      }
      return;
    }

    default: {
      for (const child of node.namedChildren) {
        extractFromNode(child, lines, exportedIdentifiers, parentQualifiedName, out);
      }
    }
  }
}

/**
 * Extracts TypeScript / JavaScript symbols (functions, arrow consts, classes,
 * methods, interfaces, type aliases, enums, exported consts) from an AST.
 */
export function extractTsSymbols(ctx: ParseContext): ParsedSymbol[] {
  const lines = ctx.source.split(/\r?\n/);
  const exportedIdentifiers = findExportedIdentifierNames(ctx.rootNode);
  const symbols: ParsedSymbol[] = [];
  for (const child of ctx.rootNode.namedChildren) {
    extractFromNode(child, lines, exportedIdentifiers, undefined, symbols);
  }
  return symbols;
}
