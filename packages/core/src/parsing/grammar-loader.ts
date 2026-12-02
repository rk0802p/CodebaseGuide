import { createRequire } from 'node:module';
import path from 'node:path';
import Parser from 'web-tree-sitter';
import type { SupportedParseLanguage } from './types.js';

const require = createRequire(import.meta.url);

const WASM_BY_LANGUAGE: Record<SupportedParseLanguage, string> = {
  ts: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  js: 'tree-sitter-javascript.wasm',
  jsx: 'tree-sitter-javascript.wasm',
  python: 'tree-sitter-python.wasm',
};

let initPromise: Promise<void> | undefined;
const grammarCache = new Map<string, Promise<Parser.Language>>();
const grammarLoadCounts = new Map<string, number>();

function resolveWasmDir(): string {
  const pkgJsonPath = require.resolve('tree-sitter-wasms/package.json');
  return path.join(path.dirname(pkgJsonPath), 'out');
}

async function ensureParserInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = Parser.init();
  }
  await initPromise;
}

/**
 * Loads and caches a tree-sitter WASM grammar for the given language.
 * Subsequent calls for the same grammar return the cached Language instance.
 */
export async function loadGrammar(language: SupportedParseLanguage): Promise<Parser.Language> {
  await ensureParserInitialized();
  const wasmFile = WASM_BY_LANGUAGE[language];
  const cached = grammarCache.get(wasmFile);
  if (cached) {
    return cached;
  }

  const wasmPath = path.join(resolveWasmDir(), wasmFile);
  grammarLoadCounts.set(wasmFile, (grammarLoadCounts.get(wasmFile) ?? 0) + 1);
  const loadPromise = Parser.Language.load(wasmPath).catch((err: unknown) => {
    grammarCache.delete(wasmFile);
    throw err;
  });
  grammarCache.set(wasmFile, loadPromise);
  return loadPromise;
}

/**
 * Returns how many times a grammar WASM file has been loaded from disk.
 */
export function getGrammarLoadCount(language: SupportedParseLanguage): number {
  const wasmFile = WASM_BY_LANGUAGE[language];
  return grammarLoadCounts.get(wasmFile) ?? 0;
}

function countSyntaxErrors(root: Parser.SyntaxNode): number {
  if (!root.hasError) {
    return 0;
  }
  let count = 0;
  const stack: Parser.SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) {
      continue;
    }
    if (node.type === 'ERROR' || node.isMissing) {
      count += 1;
    }
    if (node.hasError) {
      for (const child of node.children) {
        stack.push(child);
      }
    }
  }
  return Math.max(count, 1);
}

export interface ParsedTreeSummary<T> {
  hasSyntaxErrors: boolean;
  errorCount: number;
  value: T;
}

/**
 * Parses source text with tree-sitter, runs the callback with the root AST node,
 * and frees WASM parser/tree allocations deterministically.
 */
export async function withParsedTree<T>(
  language: SupportedParseLanguage,
  source: string,
  fn: (rootNode: Parser.SyntaxNode) => T,
): Promise<ParsedTreeSummary<T>> {
  const grammar = await loadGrammar(language);
  const parser = new Parser();
  parser.setLanguage(grammar);
  const tree = parser.parse(source);
  try {
    const rootNode = tree.rootNode;
    const hasSyntaxErrors = rootNode.hasError;
    const errorCount = countSyntaxErrors(rootNode);
    const value = fn(rootNode);
    return { hasSyntaxErrors, errorCount, value };
  } finally {
    tree.delete();
    parser.delete();
  }
}
