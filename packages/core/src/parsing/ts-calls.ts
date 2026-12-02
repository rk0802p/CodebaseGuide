import type Parser from 'web-tree-sitter';
import type { ParseContext, ParsedCall } from './types.js';

function isUpperComponentName(name: string): boolean {
  const first = name.charAt(0);
  return first >= 'A' && first <= 'Z';
}

function getAssignedName(node: Parser.SyntaxNode): string | undefined {
  const parent = node.parent;
  if (parent && parent.type === 'variable_declarator') {
    const nameNode = parent.childForFieldName('name');
    if (nameNode && nameNode.type === 'identifier') {
      return nameNode.text;
    }
  }
  return undefined;
}

function getMemberCalleeText(node: Parser.SyntaxNode): string {
  if (node.type === 'member_expression') {
    const obj = node.childForFieldName('object');
    const prop = node.childForFieldName('property');
    if (obj && prop) {
      if (obj.type === 'call_expression') {
        return prop.text;
      }
      return `${getMemberCalleeText(obj)}.${prop.text}`;
    }
  }
  return node.text;
}

function walkCalls(
  node: Parser.SyntaxNode,
  enclosing: string | undefined,
  out: ParsedCall[],
): void {
  let nextEnclosing = enclosing;

  if (node.type === 'function_declaration' || node.type === 'generator_function_declaration') {
    const name = node.childForFieldName('name')?.text ?? 'default';
    nextEnclosing = enclosing ? `${enclosing}.${name}` : name;
  } else if (node.type === 'class_declaration' || node.type === 'abstract_class_declaration') {
    const name = node.childForFieldName('name')?.text ?? 'default';
    nextEnclosing = enclosing ? `${enclosing}.${name}` : name;
  } else if (node.type === 'method_definition') {
    const name = node.childForFieldName('name')?.text;
    if (name) {
      nextEnclosing = enclosing ? `${enclosing}.${name}` : name;
    }
  } else if (
    node.type === 'arrow_function' ||
    node.type === 'function_expression' ||
    node.type === 'class'
  ) {
    const assigned = getAssignedName(node);
    if (assigned) {
      nextEnclosing = enclosing ? `${enclosing}.${assigned}` : assigned;
    }
  }

  if (node.type === 'call_expression') {
    const fnNode = node.childForFieldName('function');
    const argsNode = node.childForFieldName('arguments');
    if (fnNode) {
      const isRequireOrImport =
        fnNode.type === 'import' || (fnNode.type === 'identifier' && fnNode.text === 'require');
      if (!isRequireOrImport) {
        const isTaggedTemplate = argsNode?.type === 'template_string';
        const callKind: ParsedCall['callKind'] = isTaggedTemplate
          ? 'tagged_template'
          : fnNode.type === 'member_expression'
            ? 'member'
            : 'call';
        const call: ParsedCall = {
          callee: fnNode.type === 'member_expression' ? getMemberCalleeText(fnNode) : fnNode.text,
          line: node.startPosition.row + 1,
          callKind,
        };
        if (nextEnclosing !== undefined) {
          call.enclosingQualifiedName = nextEnclosing;
        }
        out.push(call);
      }
    }
  } else if (node.type === 'new_expression') {
    const ctor = node.childForFieldName('constructor');
    if (ctor) {
      const call: ParsedCall = {
        callee: ctor.text,
        line: node.startPosition.row + 1,
        callKind: 'new',
      };
      if (nextEnclosing !== undefined) {
        call.enclosingQualifiedName = nextEnclosing;
      }
      out.push(call);
    }
  } else if (node.type === 'jsx_opening_element' || node.type === 'jsx_self_closing_element') {
    const nameNode = node.childForFieldName('name');
    if (nameNode && isUpperComponentName(nameNode.text)) {
      const call: ParsedCall = {
        callee: nameNode.text,
        line: node.startPosition.row + 1,
        callKind: 'jsx',
      };
      if (nextEnclosing !== undefined) {
        call.enclosingQualifiedName = nextEnclosing;
      }
      out.push(call);
    }
  }

  for (const child of node.namedChildren) {
    walkCalls(child, nextEnclosing, out);
  }
}

/**
 * Extracts TS/JS call expressions, member calls, chained calls, new expressions,
 * tagged templates, and JSX component usages, attributed to the enclosing named symbol.
 */
export function extractTsCalls(ctx: ParseContext): ParsedCall[] {
  const calls: ParsedCall[] = [];
  for (const child of ctx.rootNode.namedChildren) {
    walkCalls(child, undefined, calls);
  }
  return calls;
}
