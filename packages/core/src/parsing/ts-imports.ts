import type Parser from 'web-tree-sitter';
import type { ParseContext, ParsedImport } from './types.js';

function unquoteStringNode(node: Parser.SyntaxNode): string {
  const raw = node.text;
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith('`') && raw.endsWith('`'))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function isSimpleLiteralString(node: Parser.SyntaxNode | null): boolean {
  if (!node) {
    return false;
  }
  if (node.type === 'string') {
    return true;
  }
  if (node.type === 'template_string') {
    return !node.namedChildren.some((c) => c.type === 'template_substitution');
  }
  return false;
}

function extractRequireBindingNames(callNode: Parser.SyntaxNode): string[] {
  const parent = callNode.parent;
  if (!parent || parent.type !== 'variable_declarator') {
    return [];
  }
  const nameNode = parent.childForFieldName('name');
  if (!nameNode) {
    return [];
  }
  if (nameNode.type === 'identifier') {
    return [nameNode.text];
  }
  if (nameNode.type === 'object_pattern') {
    const names: string[] = [];
    for (const child of nameNode.namedChildren) {
      if (child.type === 'shorthand_property_identifier_pattern') {
        names.push(child.text);
      } else if (child.type === 'pair_pattern') {
        const key = child.childForFieldName('key');
        if (key) {
          names.push(key.text);
        }
      }
    }
    return names;
  }
  return [];
}

/**
 * Extracts ESM imports, re-exports, CommonJS require() calls, and dynamic import() calls.
 */
export function extractTsImports(ctx: ParseContext): ParsedImport[] {
  const imports: ParsedImport[] = [];

  for (const impNode of ctx.rootNode.descendantsOfType('import_statement')) {
    const sourceNode = impNode.childForFieldName('source');
    if (!sourceNode) {
      continue;
    }
    const specifier = unquoteStringNode(sourceNode);
    const hasTypeKeyword = impNode.children.some((c) => !c.isNamed && c.text === 'type');
    const importedNames: string[] = [];
    const clause = impNode.namedChildren.find((c) => c.type === 'import_clause');
    if (clause) {
      for (const part of clause.namedChildren) {
        if (part.type === 'identifier') {
          importedNames.push(part.text);
        } else if (part.type === 'namespace_import') {
          const id = part.namedChildren.find((c) => c.type === 'identifier');
          if (id) {
            importedNames.push(id.text);
          }
        } else if (part.type === 'named_imports') {
          for (const spec of part.namedChildren) {
            if (spec.type === 'import_specifier') {
              const nameNode = spec.childForFieldName('name');
              if (nameNode) {
                importedNames.push(nameNode.text);
              }
            }
          }
        }
      }
    }

    imports.push({
      specifier,
      importedNames,
      typeOnly: hasTypeKeyword,
      kind: 'esm',
      line: impNode.startPosition.row + 1,
    });
  }

  for (const expNode of ctx.rootNode.descendantsOfType('export_statement')) {
    const sourceNode = expNode.childForFieldName('source');
    if (!sourceNode) {
      continue;
    }
    const specifier = unquoteStringNode(sourceNode);
    const hasTypeKeyword = expNode.children.some((c) => !c.isNamed && c.text === 'type');
    const hasStar = expNode.children.some((c) => !c.isNamed && c.text === '*');
    const importedNames: string[] = [];

    const exportClause = expNode.namedChildren.find((c) => c.type === 'export_clause');
    if (exportClause) {
      for (const spec of exportClause.namedChildren) {
        if (spec.type === 'export_specifier') {
          const nameNode = spec.childForFieldName('name');
          if (nameNode) {
            importedNames.push(nameNode.text);
          }
        }
      }
    }
    const nsExport = expNode.namedChildren.find((c) => c.type === 'namespace_export');
    if (nsExport) {
      const id = nsExport.namedChildren.find((c) => c.type === 'identifier');
      if (id) {
        importedNames.push(id.text);
      }
    }

    const entry: ParsedImport = {
      specifier,
      importedNames,
      typeOnly: hasTypeKeyword,
      kind: 'reexport',
      line: expNode.startPosition.row + 1,
    };
    if (hasStar && !nsExport) {
      entry.isStar = true;
    }
    imports.push(entry);
  }

  for (const callNode of ctx.rootNode.descendantsOfType('call_expression')) {
    const fnNode = callNode.childForFieldName('function');
    const argsNode = callNode.childForFieldName('arguments');
    if (!fnNode || !argsNode) {
      continue;
    }
    const firstArg = argsNode.namedChildren[0] ?? null;

    if (fnNode.type === 'import') {
      if (isSimpleLiteralString(firstArg) && firstArg) {
        imports.push({
          specifier: unquoteStringNode(firstArg),
          importedNames: [],
          typeOnly: false,
          kind: 'dynamic',
          line: callNode.startPosition.row + 1,
        });
      } else {
        imports.push({
          specifier: firstArg?.text ?? '<dynamic>',
          importedNames: [],
          typeOnly: false,
          kind: 'dynamic',
          unresolved: true,
          line: callNode.startPosition.row + 1,
        });
      }
    } else if (fnNode.type === 'identifier' && fnNode.text === 'require') {
      const boundNames = extractRequireBindingNames(callNode);
      if (isSimpleLiteralString(firstArg) && firstArg) {
        imports.push({
          specifier: unquoteStringNode(firstArg),
          importedNames: boundNames,
          typeOnly: false,
          kind: 'cjs',
          line: callNode.startPosition.row + 1,
        });
      } else {
        imports.push({
          specifier: firstArg?.text ?? '<dynamic>',
          importedNames: boundNames,
          typeOnly: false,
          kind: 'cjs',
          unresolved: true,
          line: callNode.startPosition.row + 1,
        });
      }
    }
  }

  imports.sort((a, b) => a.line - b.line);
  return imports;
}
