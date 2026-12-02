import { withParsedTree } from './grammar-loader.js';
import { extractPyCalls } from './py-calls.js';
import { extractPyImports } from './py-imports.js';
import { extractPySymbols } from './py-symbols.js';
import { extractTsCalls } from './ts-calls.js';
import { extractTsImports } from './ts-imports.js';
import { extractTsSymbols } from './ts-symbols.js';
import {
  type LanguageAdapter,
  type ParseContext,
  type ParseFileResult,
  type ParsedCall,
  type ParsedImport,
  type ParsedSymbol,
  SUPPORTED_PARSE_LANGUAGES,
  type SupportedParseLanguage,
  isSupportedParseLanguage,
} from './types.js';

/**
 * Creates a minimal adapter that returns empty extraction arrays.
 * Used as a fallback until language-specific extractors are registered.
 */
export function createNoopAdapter(language: SupportedParseLanguage): LanguageAdapter {
  return {
    language,
    extractSymbols: () => [],
    extractImports: () => [],
    extractCalls: () => [],
  };
}

/**
 * Registry mapping supported parse languages to their LanguageAdapter.
 */
export class LanguageRegistry {
  private readonly adapters = new Map<SupportedParseLanguage, LanguageAdapter>();

  constructor(initialAdapters: LanguageAdapter[] = []) {
    for (const lang of SUPPORTED_PARSE_LANGUAGES) {
      this.adapters.set(lang, createNoopAdapter(lang));
    }
    for (const adapter of initialAdapters) {
      this.adapters.set(adapter.language, adapter);
    }
  }

  register(adapter: LanguageAdapter): void {
    this.adapters.set(adapter.language, adapter);
  }

  get(language: SupportedParseLanguage): LanguageAdapter {
    return this.adapters.get(language) ?? createNoopAdapter(language);
  }
}

export function createDefaultRegistry(): LanguageRegistry {
  const tsAdapter = (language: 'ts' | 'tsx' | 'js' | 'jsx'): LanguageAdapter => ({
    language,
    extractSymbols: extractTsSymbols,
    extractImports: extractTsImports,
    extractCalls: extractTsCalls,
  });

  return new LanguageRegistry([
    tsAdapter('ts'),
    tsAdapter('tsx'),
    tsAdapter('js'),
    tsAdapter('jsx'),
    {
      language: 'python',
      extractSymbols: extractPySymbols,
      extractImports: extractPyImports,
      extractCalls: extractPyCalls,
    },
  ]);
}

export const defaultLanguageRegistry = createDefaultRegistry();

export interface ParseFileOptions {
  filePath: string;
  language: string;
  source: string;
  registry?: LanguageRegistry;
}

/**
 * Parses a single source file using tree-sitter and the registered LanguageAdapter.
 * Unsupported languages return a typed skip; syntax errors produce a flagged partial result.
 */
export async function parseFile(options: ParseFileOptions): Promise<ParseFileResult> {
  if (!isSupportedParseLanguage(options.language)) {
    return {
      status: 'skipped',
      reason: 'unsupported_language',
      language: options.language,
    };
  }

  const language = options.language;
  const registry = options.registry ?? defaultLanguageRegistry;
  const adapter = registry.get(language);

  try {
    const summary = await withParsedTree(language, options.source, (rootNode) => {
      const ctx: ParseContext = {
        filePath: options.filePath,
        language,
        source: options.source,
        rootNode,
      };
      const symbols: ParsedSymbol[] = adapter.extractSymbols(ctx);
      const imports: ParsedImport[] = adapter.extractImports(ctx);
      const calls: ParsedCall[] = adapter.extractCalls(ctx);
      return { symbols, imports, calls };
    });

    return {
      status: summary.hasSyntaxErrors ? 'partial' : 'ok',
      language,
      hasSyntaxErrors: summary.hasSyntaxErrors,
      errorCount: summary.errorCount,
      symbols: summary.value.symbols,
      imports: summary.value.imports,
      calls: summary.value.calls,
    };
  } catch (err: unknown) {
    return {
      status: 'failed',
      language,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
