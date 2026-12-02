import type Parser from 'web-tree-sitter';
import type { ParseContext, ParsedImport } from './types.js';

function isConditionalImport(node: Parser.SyntaxNode): boolean {
  let curr: Parser.SyntaxNode | null = node.parent;
  while (curr) {
    if (
      curr.type === 'if_statement' ||
      curr.type === 'try_statement' ||
      curr.type === 'except_clause' ||
      curr.type === 'else_clause' ||
      curr.type === 'elif_clause' ||
      curr.type === 'function_definition'
    ) {
      return true;
    }
    curr = curr.parent;
  }
  return false;
}

function parseFromModule(node: Parser.SyntaxNode | null): {
  specifier: string;
  relativeLevel: number;
} {
  if (!node) {
    return { specifier: '', relativeLevel: 0 };
  }
  if (node.type === 'relative_import') {
    const prefix = node.namedChildren.find((c) => c.type === 'import_prefix');
    const dotted = node.namedChildren.find((c) => c.type === 'dotted_name');
    const dots = prefix ? prefix.text.length : 1;
    const suffix = dotted ? dotted.text : '';
    return {
      specifier: `${'.'.repeat(dots)}${suffix}`,
      relativeLevel: dots,
    };
  }
  return {
    specifier: node.text,
    relativeLevel: 0,
  };
}

/**
 * Extracts Python `import ...` and `from ... import ...` statements,
 * including relative-level counting, star imports, and conditional imports.
 */
export function extractPyImports(ctx: ParseContext): ParsedImport[] {
  const imports: ParsedImport[] = [];

  for (const impNode of ctx.rootNode.descendantsOfType('import_statement')) {
    const conditional = isConditionalImport(impNode);
    for (const child of impNode.namedChildren) {
      let specifier: string | undefined;
      let localName: string | undefined;
      if (child.type === 'dotted_name') {
        specifier = child.text;
        localName = child.text;
      } else if (child.type === 'aliased_import') {
        const mod = child.childForFieldName('name');
        const alias = child.childForFieldName('alias');
        if (mod) {
          specifier = mod.text;
          localName = alias?.text ?? mod.text;
        }
      }
      if (specifier) {
        const entry: ParsedImport = {
          specifier,
          importedNames: localName ? [localName] : [],
          typeOnly: false,
          kind: 'python',
          relativeLevel: 0,
          line: impNode.startPosition.row + 1,
        };
        if (conditional) {
          entry.conditional = true;
        }
        imports.push(entry);
      }
    }
  }

  for (const fromNode of ctx.rootNode.descendantsOfType('import_from_statement')) {
    const conditional = isConditionalImport(fromNode);
    const modNode = fromNode.childForFieldName('module_name');
    const { specifier, relativeLevel } = parseFromModule(modNode);
    const isStar = fromNode.namedChildren.some((c) => c.type === 'wildcard_import');
    const importedNames: string[] = [];

    if (!isStar) {
      for (const child of fromNode.namedChildren) {
        if (child.id === modNode?.id) {
          continue;
        }
        if (child.type === 'dotted_name') {
          importedNames.push(child.text);
        } else if (child.type === 'aliased_import') {
          const orig = child.childForFieldName('name');
          if (orig) {
            importedNames.push(orig.text);
          }
        }
      }
    }

    const entry: ParsedImport = {
      specifier,
      importedNames,
      typeOnly: false,
      kind: 'python',
      relativeLevel,
      line: fromNode.startPosition.row + 1,
    };
    if (isStar) {
      entry.isStar = true;
      entry.unresolved = true;
    }
    if (conditional) {
      entry.conditional = true;
    }
    imports.push(entry);
  }

  imports.sort((a, b) => a.line - b.line);
  return imports;
}
