import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { chunks, files } from '../db/schema.js';

export const DEFAULT_FTS_LIMIT = 20;

export interface PopulateTsvOptions {
  repoId: string;
  /** When true (default), only populates rows where `tsv` is currently NULL. */
  onlyMissing?: boolean;
}

export interface FtsSearchOptions {
  repoId: string;
  query: string;
  limit?: number;
}

export interface FtsSearchHit {
  chunkId: string;
  fileId: string;
  filePath: string;
  symbolId: string | null;
  startLine: number;
  endLine: number;
  text: string;
  contentHash: string;
  score: number;
}

/**
 * Splits a single code identifier into its original form plus camelCase,
 * PascalCase, and snake_case sub-tokens.
 */
export function splitCodeIdentifier(identifier: string): string[] {
  const lower = identifier.toLowerCase();
  const parts = identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

  const tokens = new Set<string>();
  if (lower.length > 0) {
    tokens.add(lower);
  }
  for (const part of parts) {
    tokens.add(part);
  }
  return Array.from(tokens);
}

/**
 * Tokenizes code or natural-language text for Postgres `simple` full-text search,
 * preserving original identifiers while also indexing split camelCase/snake_case parts.
 */
export function tokenizeForSearch(text: string): string {
  const rawMatches = text.match(/[A-Za-z0-9_]+/g);
  if (!rawMatches || rawMatches.length === 0) {
    return '';
  }
  const output: string[] = [];
  for (const token of rawMatches) {
    for (const sub of splitCodeIdentifier(token)) {
      output.push(sub);
    }
  }
  return output.join(' ');
}

/**
 * Populates the `chunks.tsv` tsvector column using code-aware tokenization.
 */
export async function populateChunkTsvectors(
  db: DatabaseClient['db'],
  options: PopulateTsvOptions,
): Promise<number> {
  const onlyMissing = options.onlyMissing ?? true;
  const condition = onlyMissing
    ? and(eq(chunks.repoId, options.repoId), isNull(chunks.tsv))
    : eq(chunks.repoId, options.repoId);

  const rows = await db.select({ id: chunks.id, text: chunks.text }).from(chunks).where(condition);

  if (rows.length === 0) {
    return 0;
  }

  await db.transaction(async (tx) => {
    for (const row of rows) {
      const tokenized = tokenizeForSearch(row.text);
      await tx
        .update(chunks)
        .set({
          tsv: sql`to_tsvector('simple', ${tokenized})`,
        })
        .where(eq(chunks.id, row.id));
    }
  });

  return rows.length;
}

/**
 * Performs parameterized, SQL-injection-safe full-text search over a repository's chunks.
 */
export async function searchChunksFts(
  db: DatabaseClient['db'],
  options: FtsSearchOptions,
): Promise<FtsSearchHit[]> {
  const tokenizedQuery = tokenizeForSearch(options.query);
  if (tokenizedQuery.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.min(200, options.limit ?? DEFAULT_FTS_LIMIT));
  const tsQuery = sql`plainto_tsquery('simple', ${tokenizedQuery})`;
  const rankExpr = sql<number>`ts_rank_cd(${chunks.tsv}, ${tsQuery})::double precision`;

  const rows = await db
    .select({
      chunkId: chunks.id,
      fileId: chunks.fileId,
      filePath: files.path,
      symbolId: chunks.symbolId,
      startLine: chunks.startLine,
      endLine: chunks.endLine,
      text: chunks.text,
      contentHash: chunks.contentHash,
      score: rankExpr,
    })
    .from(chunks)
    .innerJoin(files, eq(chunks.fileId, files.id))
    .where(and(eq(chunks.repoId, options.repoId), sql`${chunks.tsv} @@ ${tsQuery}`))
    .orderBy(desc(rankExpr), chunks.id)
    .limit(limit);

  return rows;
}
