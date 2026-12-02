import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDatabase } from '../db/client.js';
import { getFilesByRepo, insertSymbols } from '../db/repositories.js';
import { files, symbols } from '../db/schema.js';
import { readFromContentStore } from '../ingestion/persist-files.js';
import { type ParseBatchSummary, type ParsedFileOutcome, parseFilesBatch } from './orchestrator.js';
import type { LanguageRegistry, ParseFileOptions } from './registry.js';
import type { ParseFileResult, ParsedSymbol } from './types.js';

export interface PersistParsedRepoOptions {
  db: AppDatabase;
  repoId: string;
  contentStoreDir: string;
  concurrency?: number;
  timeoutMs?: number;
  registry?: LanguageRegistry;
  parseFileFn?: (options: ParseFileOptions) => Promise<ParseFileResult>;
}

export interface PersistParsedRepoSummary {
  totalFiles: number;
  parsedFiles: number;
  skippedUnchanged: number;
  symbolsInserted: number;
  counts: ParseBatchSummary['counts'];
  outcomes: ParsedFileOutcome[];
}

/**
 * Checks structural invariants on extracted symbols for a single file.
 * Returns a list of human-readable violation strings (empty when valid).
 */
export function checkSymbolInvariants(
  extracted: readonly ParsedSymbol[],
  lineCount: number,
): string[] {
  const violations: string[] = [];
  const byQualifiedName = new Map<string, ParsedSymbol>();

  for (const sym of extracted) {
    if (sym.startLine < 1 || sym.endLine < sym.startLine || sym.endLine > lineCount) {
      violations.push(
        `Range out of bounds for ${sym.qualifiedName}: ${sym.startLine}-${sym.endLine} (lineCount=${lineCount})`,
      );
    }
    byQualifiedName.set(sym.qualifiedName, sym);
  }

  for (const sym of extracted) {
    if (sym.parentQualifiedName !== undefined) {
      const parent = byQualifiedName.get(sym.parentQualifiedName);
      if (!parent) {
        violations.push(`Missing parent ${sym.parentQualifiedName} for child ${sym.qualifiedName}`);
      } else if (sym.startLine < parent.startLine || sym.endLine > parent.endLine) {
        violations.push(
          `Child ${sym.qualifiedName} (${sym.startLine}-${sym.endLine}) outside parent ${parent.qualifiedName} (${parent.startLine}-${parent.endLine})`,
        );
      }
    }
  }

  const siblingGroups = new Map<string, ParsedSymbol[]>();
  for (const sym of extracted) {
    const key = `${sym.parentQualifiedName ?? ''}::${sym.kind}::${sym.name}`;
    const group = siblingGroups.get(key) ?? [];
    group.push(sym);
    siblingGroups.set(key, group);
  }

  for (const [key, group] of siblingGroups) {
    if (group.length < 2) {
      continue;
    }
    const sorted = [...group].sort((a, b) => a.startLine - b.startLine);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      if (prev && curr && curr.startLine <= prev.endLine) {
        violations.push(
          `Overlapping sibling symbols for ${key}: ${prev.startLine}-${prev.endLine} and ${curr.startLine}-${curr.endLine}`,
        );
      }
    }
  }

  return violations;
}

async function insertFileSymbolsTopologically(
  tx: AppDatabase,
  fileId: string,
  extracted: readonly ParsedSymbol[],
): Promise<number> {
  if (extracted.length === 0) {
    return 0;
  }

  const insertedByQualifiedName = new Map<string, string>();
  const remaining = [...extracted];
  let totalInserted = 0;

  while (remaining.length > 0) {
    const ready: ParsedSymbol[] = [];
    const deferred: ParsedSymbol[] = [];

    for (const sym of remaining) {
      if (
        sym.parentQualifiedName === undefined ||
        insertedByQualifiedName.has(sym.parentQualifiedName)
      ) {
        ready.push(sym);
      } else {
        deferred.push(sym);
      }
    }

    const batch = ready.length > 0 ? ready : deferred.splice(0, deferred.length);
    const rows = await insertSymbols(
      tx,
      batch.map((sym) => ({
        fileId,
        name: sym.name,
        qualifiedName: sym.qualifiedName,
        kind: sym.kind,
        startLine: sym.startLine,
        endLine: sym.endLine,
        signature: sym.signature,
        parentSymbolId: sym.parentQualifiedName
          ? (insertedByQualifiedName.get(sym.parentQualifiedName) ?? null)
          : null,
        exported: sym.exported,
      })),
    );

    for (let i = 0; i < batch.length; i++) {
      const sym = batch[i];
      const row = rows[i];
      if (sym && row) {
        insertedByQualifiedName.set(sym.qualifiedName, row.id);
      }
    }

    totalInserted += rows.length;
    remaining.length = 0;
    remaining.push(...deferred);
  }

  return totalInserted;
}

/**
 * Parses all unparsed or hash-changed files for a repository and persists
 * symbols and parse status idempotently.
 */
export async function persistParsedRepoFiles(
  options: PersistParsedRepoOptions,
): Promise<PersistParsedRepoSummary> {
  const validRepoId = z.string().uuid().parse(options.repoId);
  const repoFiles = await getFilesByRepo(options.db, validRepoId);
  const toParseFiles = repoFiles.filter((file) => file.parsedContentHash !== file.contentHash);
  const skippedUnchanged = repoFiles.length - toParseFiles.length;

  if (toParseFiles.length === 0) {
    return {
      totalFiles: repoFiles.length,
      parsedFiles: 0,
      skippedUnchanged,
      symbolsInserted: 0,
      counts: { total: 0, ok: 0, partial: 0, skipped: 0, failed: 0 },
      outcomes: [],
    };
  }

  const fileByPath = new Map(toParseFiles.map((file) => [file.path, file]));
  const inputs = await Promise.all(
    toParseFiles.map(async (file) => ({
      path: file.path,
      language: file.language,
      source: await readFromContentStore(options.contentStoreDir, file.contentHash),
    })),
  );

  const batchOptions: Parameters<typeof parseFilesBatch>[0] = {
    files: inputs,
  };
  if (options.concurrency !== undefined) {
    batchOptions.concurrency = options.concurrency;
  }
  if (options.timeoutMs !== undefined) {
    batchOptions.timeoutMs = options.timeoutMs;
  }
  if (options.registry !== undefined) {
    batchOptions.registry = options.registry;
  }
  if (options.parseFileFn !== undefined) {
    batchOptions.parseFileFn = options.parseFileFn;
  }

  const summary = await parseFilesBatch(batchOptions);

  let symbolsInserted = 0;
  await options.db.transaction(async (tx) => {
    const fileIdsToReplace = summary.outcomes
      .map((outcome) => fileByPath.get(outcome.path)?.id)
      .filter((id): id is string => id !== undefined);

    if (fileIdsToReplace.length > 0) {
      await tx.delete(symbols).where(inArray(symbols.fileId, fileIdsToReplace));
    }

    for (const outcome of summary.outcomes) {
      const fileRow = fileByPath.get(outcome.path);
      if (!fileRow) {
        continue;
      }

      if (outcome.parseStatus === 'ok' || outcome.parseStatus === 'partial') {
        symbolsInserted += await insertFileSymbolsTopologically(
          tx as unknown as AppDatabase,
          fileRow.id,
          outcome.symbols,
        );
      }

      await tx
        .update(files)
        .set({
          parseStatus: outcome.parseStatus,
          parseError: outcome.parseError ?? null,
          parsedContentHash: outcome.parseStatus === 'failed' ? null : fileRow.contentHash,
        })
        .where(eq(files.id, fileRow.id));
    }
  });

  return {
    totalFiles: repoFiles.length,
    parsedFiles: toParseFiles.length,
    skippedUnchanged,
    symbolsInserted,
    counts: summary.counts,
    outcomes: summary.outcomes,
  };
}
