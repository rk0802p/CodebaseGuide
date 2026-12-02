import type Parser from 'web-tree-sitter';
import type { ParseContext, ParsedSymbol } from './types.js';

function getLineText(lines: string[], zeroBasedRow: number): string {
  return (lines[zeroBasedRow] ?? '').trim();
}

function isExportedPythonName(name: string): boolean {
  if (name === '__all__') {
    return true;
  }
  return !name.startsWith('_');
}

function extractDocHint(bodyNode: Parser.SyntaxNode | null): string | undefined {
  if (!bodyNode) {
    return undefined;
  }
  const firstStmt = bodyNode.namedChildren[0];
  if (!firstStmt || firstStmt.type !== 'expression_statement') {
    return undefined;
  }
  const expr = firstStmt.namedChildren[0];
  if (!expr || expr.type !== 'string') {
    return undefined;
  }
  let text = expr.text.trim();
  for (const quote of ['"""', "'''", '"', "'"]) {
    if (text.startsWith(quote) && text.endsWith(quote) && text.length >= quote.length * 2) {
      text = text.slice(quote.length, -quote.length);
      break;
    }
  }
  const firstLine = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return firstLine || undefined;
}

function extractPyNode(
  node: Parser.SyntaxNode,
  lines: string[],
  parentQualifiedName: string | undefined,
  insideClass: boolean,
  out: ParsedSymbol[],
): void {
  if (node.type === 'decorated_definition') {
    const defNode = node.childForFieldName('definition');
    if (defNode) {
      extractPyNode(defNode, lines, parentQualifiedName, insideClass, out);
    }
    return;
  }

  if (node.type === 'class_definition') {
    const nameNode = node.childForFieldName('name');
    if (!nameNode) {
      return;
    }
    const name = nameNode.text;
    const qualifiedName = parentQualifiedName ? `${parentQualifiedName}.${name}` : name;
    const body = node.childForFieldName('body');
    const docHint = extractDocHint(body);
    const sym: ParsedSymbol = {
      name,
      qualifiedName,
      kind: 'class',
      signature: getLineText(lines, node.startPosition.row),
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      exported: isExportedPythonName(name),
    };
    if (parentQualifiedName !== undefined) {
      sym.parentQualifiedName = parentQualifiedName;
    }
    if (docHint !== undefined) {
      sym.docHint = docHint;
    }
    out.push(sym);

    if (body) {
      for (const child of body.namedChildren) {
        extractPyNode(child, lines, qualifiedName, true, out);
      }
    }
    return;
  }

  if (node.type === 'function_definition') {
    const nameNode = node.childForFieldName('name');
    if (!nameNode) {
      return;
    }
    const name = nameNode.text;
    const qualifiedName = parentQualifiedName ? `${parentQualifiedName}.${name}` : name;
    const body = node.childForFieldName('body');
    const docHint = extractDocHint(body);
    const sym: ParsedSymbol = {
      name,
      qualifiedName,
      kind: insideClass ? 'method' : 'function',
      signature: getLineText(lines, node.startPosition.row),
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      exported: isExportedPythonName(name),
    };
    if (parentQualifiedName !== undefined) {
      sym.parentQualifiedName = parentQualifiedName;
    }
    if (docHint !== undefined) {
      sym.docHint = docHint;
    }
    out.push(sym);

    if (body) {
      for (const child of body.namedChildren) {
        extractPyNode(child, lines, qualifiedName, false, out);
      }
    }
    return;
  }

  if (parentQualifiedName === undefined && !insideClass && node.type === 'expression_statement') {
    const assign = node.namedChildren[0];
    if (assign && assign.type === 'assignment') {
      const left = assign.childForFieldName('left');
      const right = assign.childForFieldName('right');
      if (left && left.type === 'identifier' && right?.type !== 'lambda') {
        const name = left.text;
        out.push({
          name,
          qualifiedName: name,
          kind: 'constant',
          signature: getLineText(lines, node.startPosition.row),
          startLine: node.startPosition.row + 1,
          endLine: node.endPosition.row + 1,
          exported: isExportedPythonName(name),
        });
      }
    }
  }
}

/**
 * Extracts Python functions, async functions, classes, methods,
 * module-level constants, and docstring first-line hints.
 */
export function extractPySymbols(ctx: ParseContext): ParsedSymbol[] {
  const lines = ctx.source.split(/\r?\n/);
  const symbols: ParsedSymbol[] = [];
  for (const child of ctx.rootNode.namedChildren) {
    extractPyNode(child, lines, undefined, false, symbols);
  }
  return symbols;
}
