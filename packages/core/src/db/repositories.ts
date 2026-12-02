import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDatabase } from './client.js';
import { edges, files, llmCache, repos, symbols } from './schema.js';

export const INSERT_BATCH_SIZE = 500;

export const UpsertRepoInputSchema = z.object({
  url: z.string().min(1),
  owner: z.string().min(1),
  name: z.string().min(1),
  defaultBranch: z.string().min(1).nullable().optional(),
  indexedSha: z.string().min(1).nullable().optional(),
  status: z.string().min(1).default('pending'),
  errorCode: z.string().nullable().optional(),
});
export type UpsertRepoInput = z.infer<typeof UpsertRepoInputSchema>;

export const UpsertFileInputSchema = z.object({
  path: z.string().min(1),
  language: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  lineCount: z.number().int().nonnegative(),
  contentHash: z.string().min(1),
  isTest: z.boolean().default(false),
  isGenerated: z.boolean().default(false),
});
export type UpsertFileInput = z.infer<typeof UpsertFileInputSchema>;

export const InsertSymbolInputSchema = z.object({
  fileId: z.string().uuid(),
  name: z.string().min(1),
  qualifiedName: z.string().min(1),
  kind: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  signature: z.string().nullable().optional(),
  parentSymbolId: z.string().uuid().nullable().optional(),
  exported: z.boolean().default(false),
});
export type InsertSymbolInput = z.infer<typeof InsertSymbolInputSchema>;

export const InsertEdgeInputSchema = z.object({
  repoId: z.string().uuid(),
  srcType: z.string().min(1),
  srcId: z.string().min(1),
  dstType: z.string().min(1),
  dstId: z.string().min(1),
  kind: z.string().min(1),
  confidence: z.number().min(0).max(1),
  meta: z.record(z.string(), z.unknown()).default({}),
});
export type InsertEdgeInput = z.infer<typeof InsertEdgeInputSchema>;

export const NeighborsQuerySchema = z.object({
  repoId: z.string().uuid(),
  nodeId: z.string().min(1),
  direction: z.enum(['out', 'in', 'both']).default('both'),
  kinds: z.array(z.string().min(1)).optional(),
  limit: z.number().int().positive().max(1000).default(200),
});
export type NeighborsQuery = z.infer<typeof NeighborsQuerySchema>;

export const UpsertLlmCacheInputSchema = z.object({
  cacheKey: z.string().min(1),
  promptVersion: z.string().min(1),
  modelClass: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  responseText: z.string(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
});
export type UpsertLlmCacheInput = z.infer<typeof UpsertLlmCacheInputSchema>;

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}

/**
 * Inserts a new repo row and returns it.
 *
 * @param db - Drizzle database handle.
 * @param input - Repo metadata validated by `UpsertRepoInputSchema`.
 * @returns The inserted repo row.
 * @throws {z.ZodError} When input validation fails.
 */
export async function createRepo(db: AppDatabase, input: UpsertRepoInput) {
  const parsed = UpsertRepoInputSchema.parse(input);
  const [row] = await db
    .insert(repos)
    .values({
      url: parsed.url,
      owner: parsed.owner,
      name: parsed.name,
      defaultBranch: parsed.defaultBranch ?? null,
      indexedSha: parsed.indexedSha ?? null,
      status: parsed.status,
      errorCode: parsed.errorCode ?? null,
    })
    .returning();
  if (!row) {
    throw new Error('Failed to insert repo row');
  }
  return row;
}

/**
 * Fetches a repo row by its UUID.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Repo UUID.
 * @returns The repo row, or `undefined` if not found.
 * @throws {z.ZodError} When `repoId` is not a valid UUID.
 */
export async function getRepoById(db: AppDatabase, repoId: string) {
  const id = z.string().uuid().parse(repoId);
  const [row] = await db.select().from(repos).where(eq(repos.id, id));
  return row;
}

export const UpdateRepoPinInputSchema = z.object({
  indexedSha: z.string().regex(/^[0-9a-f]{40}$/i, 'indexedSha must be a 40-char hex SHA'),
  defaultBranch: z.string().min(1),
});
export type UpdateRepoPinInput = z.infer<typeof UpdateRepoPinInputSchema>;

/**
 * Stores the pinned commit SHA and resolved default branch on a repository row.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Target repository UUID.
 * @param input - Validated `indexedSha` and `defaultBranch`.
 * @returns The updated repo row.
 * @throws {z.ZodError} When `repoId` or pin metadata is invalid.
 */
export async function updateRepoPin(db: AppDatabase, repoId: string, input: UpdateRepoPinInput) {
  const id = z.string().uuid().parse(repoId);
  const parsed = UpdateRepoPinInputSchema.parse(input);
  const [row] = await db
    .update(repos)
    .set({
      indexedSha: parsed.indexedSha.toLowerCase(),
      defaultBranch: parsed.defaultBranch,
      updatedAt: new Date(),
    })
    .where(eq(repos.id, id))
    .returning();
  if (!row) {
    throw new Error(`Repo not found for pin update: ${id}`);
  }
  return row;
}

/**
 * Updates a repository's lifecycle `status` and optional `errorCode`.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Target repository UUID.
 * @param status - New status string.
 * @param errorCode - Optional error code when status indicates failure.
 * @returns The updated repo row.
 */
export async function updateRepoStatus(
  db: AppDatabase,
  repoId: string,
  status: string,
  errorCode?: string | null,
) {
  const id = z.string().uuid().parse(repoId);
  const validStatus = z.string().min(1).parse(status);
  const [row] = await db
    .update(repos)
    .set({
      status: validStatus,
      errorCode: errorCode ?? null,
      updatedAt: new Date(),
    })
    .where(eq(repos.id, id))
    .returning();
  if (!row) {
    throw new Error(`Repo not found for status update: ${id}`);
  }
  return row;
}

/**
 * Upserts file rows for a repository in bounded batches.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Owning repository UUID.
 * @param items - File metadata records to upsert by `(repo_id, path)`.
 * @returns All upserted file rows.
 * @throws {z.ZodError} When `repoId` or any file item fails validation.
 */
export async function upsertFiles(
  db: AppDatabase,
  repoId: string,
  items: readonly UpsertFileInput[],
) {
  const validRepoId = z.string().uuid().parse(repoId);
  if (items.length === 0) {
    return [];
  }
  const parsedItems = z.array(UpsertFileInputSchema).parse(items);
  const results = [];

  for (const batch of chunkArray(parsedItems, INSERT_BATCH_SIZE)) {
    const rows = await db
      .insert(files)
      .values(
        batch.map((item) => ({
          repoId: validRepoId,
          path: item.path,
          language: item.language,
          sizeBytes: item.sizeBytes,
          lineCount: item.lineCount,
          contentHash: item.contentHash,
          isTest: item.isTest,
          isGenerated: item.isGenerated,
        })),
      )
      .onConflictDoUpdate({
        target: [files.repoId, files.path],
        set: {
          language: sql`excluded.language`,
          sizeBytes: sql`excluded.size_bytes`,
          lineCount: sql`excluded.line_count`,
          contentHash: sql`excluded.content_hash`,
          isTest: sql`excluded.is_test`,
          isGenerated: sql`excluded.is_generated`,
        },
      })
      .returning();
    results.push(...rows);
  }

  return results;
}

/**
 * Lists all files belonging to a repository.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Owning repository UUID.
 * @returns Array of file rows for the repository.
 * @throws {z.ZodError} When `repoId` is not a valid UUID.
 */
export async function getFilesByRepo(db: AppDatabase, repoId: string) {
  const validRepoId = z.string().uuid().parse(repoId);
  return db.select().from(files).where(eq(files.repoId, validRepoId));
}

/**
 * Deletes file rows for a repository matching the given relative paths in batches.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Owning repository UUID.
 * @param paths - Relative file paths to remove.
 * @returns Number of deleted rows.
 * @throws {z.ZodError} When `repoId` or `paths` fail validation.
 */
export async function deleteFilesByPaths(
  db: AppDatabase,
  repoId: string,
  paths: readonly string[],
): Promise<number> {
  const validRepoId = z.string().uuid().parse(repoId);
  if (paths.length === 0) {
    return 0;
  }
  const validPaths = z.array(z.string().min(1)).parse(paths);
  let deleted = 0;

  for (const batch of chunkArray(validPaths, INSERT_BATCH_SIZE)) {
    const rows = await db
      .delete(files)
      .where(and(eq(files.repoId, validRepoId), inArray(files.path, batch)))
      .returning({ id: files.id });
    deleted += rows.length;
  }

  return deleted;
}

/**
 * Inserts symbol rows in bounded batches.
 *
 * @param db - Drizzle database handle.
 * @param items - Symbol records to insert.
 * @returns All inserted symbol rows.
 * @throws {z.ZodError} When any symbol fails validation.
 */
export async function insertSymbols(db: AppDatabase, items: readonly InsertSymbolInput[]) {
  if (items.length === 0) {
    return [];
  }
  const parsedItems = z.array(InsertSymbolInputSchema).parse(items);
  const results = [];

  for (const batch of chunkArray(parsedItems, INSERT_BATCH_SIZE)) {
    const rows = await db
      .insert(symbols)
      .values(
        batch.map((item) => ({
          fileId: item.fileId,
          name: item.name,
          qualifiedName: item.qualifiedName,
          kind: item.kind,
          startLine: item.startLine,
          endLine: item.endLine,
          signature: item.signature ?? null,
          parentSymbolId: item.parentSymbolId ?? null,
          exported: item.exported,
        })),
      )
      .returning();
    results.push(...rows);
  }

  return results;
}

/**
 * Inserts graph edge rows in bounded batches.
 *
 * @param db - Drizzle database handle.
 * @param items - Edge records to insert.
 * @returns All inserted edge rows.
 * @throws {z.ZodError} When any edge fails validation.
 */
export async function insertEdges(db: AppDatabase, items: readonly InsertEdgeInput[]) {
  if (items.length === 0) {
    return [];
  }
  const parsedItems = z.array(InsertEdgeInputSchema).parse(items);
  const results = [];

  for (const batch of chunkArray(parsedItems, INSERT_BATCH_SIZE)) {
    const rows = await db.insert(edges).values(batch).returning();
    results.push(...rows);
  }

  return results;
}

/**
 * Queries bounded neighbor edges for a node in a repository.
 *
 * @param db - Drizzle database handle.
 * @param query - Neighbor filter (`repoId`, `nodeId`, `direction`, optional `kinds`, `limit`).
 * @returns Matching edge rows up to `limit`.
 * @throws {z.ZodError} When query parameters fail validation.
 */
export async function neighbors(db: AppDatabase, query: NeighborsQuery) {
  const q = NeighborsQuerySchema.parse(query);
  const conditions = [eq(edges.repoId, q.repoId)];

  if (q.direction === 'out') {
    conditions.push(eq(edges.srcId, q.nodeId));
  } else if (q.direction === 'in') {
    conditions.push(eq(edges.dstId, q.nodeId));
  } else {
    const either = or(eq(edges.srcId, q.nodeId), eq(edges.dstId, q.nodeId));
    if (either) {
      conditions.push(either);
    }
  }

  if (q.kinds !== undefined && q.kinds.length > 0) {
    conditions.push(inArray(edges.kind, q.kinds));
  }

  return db
    .select()
    .from(edges)
    .where(and(...conditions))
    .limit(q.limit);
}

/**
 * Stores or updates an LLM cache entry keyed by `cacheKey`.
 *
 * @param db - Drizzle database handle.
 * @param entry - Cache entry payload validated by `UpsertLlmCacheInputSchema`.
 * @returns The stored cache row.
 */
export async function upsertLlmCache(db: AppDatabase, entry: UpsertLlmCacheInput) {
  const parsed = UpsertLlmCacheInputSchema.parse(entry);
  const [row] = await db
    .insert(llmCache)
    .values(parsed)
    .onConflictDoUpdate({
      target: llmCache.cacheKey,
      set: {
        responseText: sql`excluded.response_text`,
        provider: sql`excluded.provider`,
        model: sql`excluded.model`,
        inputTokens: sql`excluded.input_tokens`,
        outputTokens: sql`excluded.output_tokens`,
      },
    })
    .returning();
  if (!row) {
    throw new Error('Failed to upsert llm_cache row');
  }
  return row;
}

/**
 * Retrieves an LLM cache entry by its deterministic key.
 *
 * @param db - Drizzle database handle.
 * @param cacheKey - SHA-256 cache key.
 * @returns The cached row, or `undefined` on a cache miss.
 */
export async function getLlmCache(db: AppDatabase, cacheKey: string) {
  const key = z.string().min(1).parse(cacheKey);
  const [row] = await db.select().from(llmCache).where(eq(llmCache.cacheKey, key));
  return row;
}
