import type Parser from 'web-tree-sitter';
import type { ParseContext, ParsedCall } from './types.js';

function getAttributeCalleeText(node: Parser.SyntaxNode): string {
  if (node.type === 'attribute') {
    const obj = node.childForFieldName('object');
    const attr = node.childForFieldName('attribute');
    if (obj && attr) {
      if (obj.type === 'call') {
        return attr.text;
      }
      return `${getAttributeCalleeText(obj)}.${attr.text}`;
    }
  }
  return node.text;
}

function getTargetQualifiedName(
  defNode: Parser.SyntaxNode | null,
  enclosing: string | undefined,
): string | undefined {
  if (!defNode) {
    return enclosing;
  }
  if (defNode.type === 'class_definition' || defNode.type === 'function_definition') {
    const name = defNode.childForFieldName('name')?.text;
    if (name) {
      return enclosing ? `${enclosing}.${name}` : name;
    }
  }
  return enclosing;
}

function walkPyCalls(
  node: Parser.SyntaxNode,
  enclosing: string | undefined,
  out: ParsedCall[],
): void {
  if (node.type === 'decorated_definition') {
    const defNode = node.childForFieldName('definition');
    const targetName = getTargetQualifiedName(defNode, enclosing);
    for (const child of node.namedChildren) {
      if (child.type === 'decorator') {
        const expr = child.namedChildren[0];
        if (expr) {
          const calleeNode = expr.type === 'call' ? expr.childForFieldName('function') : expr;
          if (calleeNode) {
            const call: ParsedCall = {
              callee:
                calleeNode.type === 'attribute'
                  ? getAttributeCalleeText(calleeNode)
                  : calleeNode.text,
              line: child.startPosition.row + 1,
              callKind: 'decorator',
            };
            if (targetName !== undefined) {
              call.enclosingQualifiedName = targetName;
            }
            out.push(call);
          }
        }
      } else if (defNode && child.id === defNode.id) {
        walkPyCalls(child, enclosing, out);
      }
    }
    return;
  }

  let nextEnclosing = enclosing;
  if (node.type === 'class_definition' || node.type === 'function_definition') {
    const name = node.childForFieldName('name')?.text;
    if (name) {
      nextEnclosing = enclosing ? `${enclosing}.${name}` : name;
    }
  }

  if (node.type === 'call') {
    const fnNode = node.childForFieldName('function');
    if (fnNode) {
      const callKind: ParsedCall['callKind'] = fnNode.type === 'attribute' ? 'member' : 'call';
      const call: ParsedCall = {
        callee: fnNode.type === 'attribute' ? getAttributeCalleeText(fnNode) : fnNode.text,
        line: node.startPosition.row + 1,
        callKind,
      };
      if (nextEnclosing !== undefined) {
        call.enclosingQualifiedName = nextEnclosing;
      }
      out.push(call);
    }
  }

  for (const child of node.namedChildren) {
    walkPyCalls(child, nextEnclosing, out);
  }
}

/**
 * Extracts Python call expressions, method calls, decorators as calls,
 * and calls inside comprehensions/lambdas attributed to the enclosing named symbol.
 */
export function extractPyCalls(ctx: ParseContext): ParsedCall[] {
  const calls: ParsedCall[] = [];
  for (const child of ctx.rootNode.namedChildren) {
    walkPyCalls(child, undefined, calls);
  }
  return calls;
}
