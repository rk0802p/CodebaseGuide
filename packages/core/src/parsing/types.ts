import type Parser from 'web-tree-sitter';
import type { SymbolKind } from '../domain/schemas.js';

export const SUPPORTED_PARSE_LANGUAGES = ['ts', 'tsx', 'js', 'jsx', 'python'] as const;

export type SupportedParseLanguage = (typeof SUPPORTED_PARSE_LANGUAGES)[number];

export function isSupportedParseLanguage(language: string): language is SupportedParseLanguage {
  return (SUPPORTED_PARSE_LANGUAGES as readonly string[]).includes(language);
}

/**
 * Normalizes ingestion DetectedLanguage aliases (`typescript`, `javascript`)
 * to canonical SupportedParseLanguage keys (`ts`, `js`, `tsx`, `jsx`, `python`).
 */
export function normalizeParseLanguage(language: string): SupportedParseLanguage | null {
  if (language === 'typescript') {
    return 'ts';
  }
  if (language === 'javascript') {
    return 'js';
  }
  if (isSupportedParseLanguage(language)) {
    return language;
  }
  return null;
}

export interface ParsedSymbol {
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  signature: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  parentQualifiedName?: string;
  docHint?: string;
}

export type ParsedImportKind = 'esm' | 'cjs' | 'dynamic' | 'reexport' | 'python';

export interface ParsedImport {
  specifier: string;
  importedNames: string[];
  typeOnly: boolean;
  kind: ParsedImportKind;
  line: number;
  relativeLevel?: number;
  isStar?: boolean;
  conditional?: boolean;
  unresolved?: boolean;
}

export type ParsedCallKind = 'call' | 'member' | 'new' | 'tagged_template' | 'jsx' | 'decorator';

export interface ParsedCall {
  callee: string;
  enclosingQualifiedName?: string;
  line: number;
  callKind: ParsedCallKind;
}

export interface ParseContext {
  filePath: string;
  language: SupportedParseLanguage;
  source: string;
  rootNode: Parser.SyntaxNode;
}

export interface LanguageAdapter {
  readonly language: SupportedParseLanguage;
  extractSymbols(ctx: ParseContext): ParsedSymbol[];
  extractImports(ctx: ParseContext): ParsedImport[];
  extractCalls(ctx: ParseContext): ParsedCall[];
}

export type ParseFileResult =
  | {
      status: 'ok' | 'partial';
      language: SupportedParseLanguage;
      hasSyntaxErrors: boolean;
      errorCount: number;
      symbols: ParsedSymbol[];
      imports: ParsedImport[];
      calls: ParsedCall[];
    }
  | {
      status: 'skipped';
      reason: 'unsupported_language';
      language: string;
    }
  | {
      status: 'failed';
      language: string;
      error: string;
    };
