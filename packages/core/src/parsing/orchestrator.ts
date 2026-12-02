import {
  type LanguageRegistry,
  type ParseFileOptions,
  defaultLanguageRegistry,
  parseFile,
} from './registry.js';
import type { ParseFileResult, ParsedCall, ParsedImport, ParsedSymbol } from './types.js';

export interface ParseInputFile {
  path: string;
  language: string;
  source: string;
}

export interface ParsedFileOutcome {
  path: string;
  language: string;
  parseStatus: 'ok' | 'partial' | 'skipped' | 'failed';
  parseError?: string;
  symbols: ParsedSymbol[];
  imports: ParsedImport[];
  calls: ParsedCall[];
}

export interface ParseBatchOptions {
  files: ParseInputFile[];
  concurrency?: number;
  timeoutMs?: number;
  registry?: LanguageRegistry;
  parseFileFn?: (options: ParseFileOptions) => Promise<ParseFileResult>;
}

export interface ParseBatchSummary {
  outcomes: ParsedFileOutcome[];
  counts: {
    total: number;
    ok: number;
    partial: number;
    skipped: number;
    failed: number;
  };
}

async function parseSingleWithTimeout(
  file: ParseInputFile,
  timeoutMs: number,
  registry: LanguageRegistry,
  parseFileFn: (options: ParseFileOptions) => Promise<ParseFileResult>,
): Promise<ParsedFileOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race<ParseFileResult>([
      parseFileFn({
        filePath: file.path,
        language: file.language,
        source: file.source,
        registry,
      }),
      new Promise<ParseFileResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            status: 'failed',
            language: file.language,
            error: `Parse timed out after ${timeoutMs}ms`,
          });
        }, timeoutMs);
      }),
    ]);

    if (result.status === 'ok' || result.status === 'partial') {
      const outcome: ParsedFileOutcome = {
        path: file.path,
        language: file.language,
        parseStatus: result.status,
        symbols: result.symbols,
        imports: result.imports,
        calls: result.calls,
      };
      if (result.hasSyntaxErrors) {
        outcome.parseError = `Syntax errors detected (${result.errorCount})`;
      }
      return outcome;
    }

    if (result.status === 'skipped') {
      return {
        path: file.path,
        language: file.language,
        parseStatus: 'skipped',
        parseError: result.reason,
        symbols: [],
        imports: [],
        calls: [],
      };
    }

    return {
      path: file.path,
      language: file.language,
      parseStatus: 'failed',
      parseError: result.status === 'failed' ? result.error : 'Unknown parse error',
      symbols: [],
      imports: [],
      calls: [],
    };
  } catch (err: unknown) {
    return {
      path: file.path,
      language: file.language,
      parseStatus: 'failed',
      parseError: err instanceof Error ? err.message : String(err),
      symbols: [],
      imports: [],
      calls: [],
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Parses a batch of files with bounded concurrency, per-file timeouts,
 * isolated failure capture, and deterministic path-sorted output.
 */
export async function parseFilesBatch(options: ParseBatchOptions): Promise<ParseBatchSummary> {
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const timeoutMs = Math.max(1, options.timeoutMs ?? 5_000);
  const registry = options.registry ?? defaultLanguageRegistry;
  const parseFileFn = options.parseFileFn ?? parseFile;

  const outcomes: ParsedFileOutcome[] = [];
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < options.files.length) {
      const idx = cursor;
      cursor += 1;
      const file = options.files[idx];
      if (!file) {
        continue;
      }
      const outcome = await parseSingleWithTimeout(file, timeoutMs, registry, parseFileFn);
      outcomes.push(outcome);
    }
  }

  const workerCount = Math.min(concurrency, Math.max(1, options.files.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  outcomes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const counts = {
    total: outcomes.length,
    ok: 0,
    partial: 0,
    skipped: 0,
    failed: 0,
  };
  for (const outcome of outcomes) {
    counts[outcome.parseStatus] += 1;
  }

  return { outcomes, counts };
}
