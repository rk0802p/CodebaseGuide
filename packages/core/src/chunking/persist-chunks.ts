import crypto from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { INSERT_BATCH_SIZE } from '../db/repositories.js';
import { chunks, symbols } from '../db/schema.js';
import type { CodeChunk } from './chunker.js';

export interface FileChunksInput {
  fileId: string;
  chunks: readonly CodeChunk[];
  /** Optional map from symbol qualifiedName -> symbol UUID; queried automatically if omitted. */
  symbolIdByQualifiedName?: ReadonlyMap<string, string>;
}

export interface PersistChunksOptions {
  repoId: string;
  files: readonly FileChunksInput[];
}

export interface PersistChunksSummary {
  inserted: number;
  kept: number;
  updated: number;
  deleted: number;
}

/**
 * Derives a deterministic, repo-scoped UUID for a chunk row from `(repoId, contentHash)`
 * so identical files in different repos never collide on the primary key.
 */
export function deriveRepoChunkId(repoId: string, contentHash: string): string {
  const hex = crypto
    .createHash('sha256')
    .update(`${repoId}:${contentHash}`)
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Persists chunks for a set of files idempotently, keyed by `content_hash`.
 * Unchanged chunks are left untouched in Postgres so existing embeddings and tsvectors
 * are preserved; only added or modified chunks are inserted, and stale chunks are deleted.
 */
export async function persistChunks(
  db: DatabaseClient['db'],
  options: PersistChunksOptions,
): Promise<PersistChunksSummary> {
  if (options.files.length === 0) {
    return { inserted: 0, kept: 0, updated: 0, deleted: 0 };
  }

  const fileIds = options.files.map((f) => f.fileId);

  return db.transaction(async (tx) => {
    const existingRows = await tx
      .select({
        id: chunks.id,
        fileId: chunks.fileId,
        symbolId: chunks.symbolId,
        contentHash: chunks.contentHash,
      })
      .from(chunks)
      .where(and(eq(chunks.repoId, options.repoId), inArray(chunks.fileId, fileIds)));

    const existingByFile = new Map<string, Map<string, { id: string; symbolId: string | null }>>();
    for (const row of existingRows) {
      let byHash = existingByFile.get(row.fileId);
      if (!byHash) {
        byHash = new Map();
        existingByFile.set(row.fileId, byHash);
      }
      byHash.set(row.contentHash, { id: row.id, symbolId: row.symbolId });
    }

    // Load symbolId lookup for any file that didn't provide an explicit map
    const filesNeedingSymbolLookup = options.files
      .filter((f) => !f.symbolIdByQualifiedName && f.chunks.some((c) => c.symbolQualifiedName))
      .map((f) => f.fileId);

    const symbolMapsByFile = new Map<string, Map<string, string>>();
    if (filesNeedingSymbolLookup.length > 0) {
      const symbolRows = await tx
        .select({
          id: symbols.id,
          fileId: symbols.fileId,
          qualifiedName: symbols.qualifiedName,
        })
        .from(symbols)
        .where(inArray(symbols.fileId, filesNeedingSymbolLookup));
      for (const s of symbolRows) {
        let map = symbolMapsByFile.get(s.fileId);
        if (!map) {
          map = new Map();
          symbolMapsByFile.set(s.fileId, map);
        }
        map.set(s.qualifiedName, s.id);
      }
    }

    const toDeleteIds: string[] = [];
    const toUpdateSymbol: Array<{ id: string; symbolId: string | null }> = [];
    const toInsert: Array<{
      id: string;
      repoId: string;
      fileId: string;
      symbolId: string | null;
      startLine: number;
      endLine: number;
      text: string;
      contentHash: string;
    }> = [];

    let kept = 0;

    for (const fileInput of options.files) {
      const existingForFile = existingByFile.get(fileInput.fileId) ?? new Map();
      const symbolLookup =
        fileInput.symbolIdByQualifiedName ?? symbolMapsByFile.get(fileInput.fileId);
      const seenHashes = new Set<string>();

      for (const chunk of fileInput.chunks) {
        if (seenHashes.has(chunk.contentHash)) {
          continue;
        }
        seenHashes.add(chunk.contentHash);

        const resolvedSymbolId = chunk.symbolQualifiedName
          ? (symbolLookup?.get(chunk.symbolQualifiedName) ?? null)
          : null;

        const existing = existingForFile.get(chunk.contentHash);
        if (existing) {
          if (existing.symbolId !== resolvedSymbolId) {
            toUpdateSymbol.push({ id: existing.id, symbolId: resolvedSymbolId });
          } else {
            kept++;
          }
        } else {
          toInsert.push({
            id: deriveRepoChunkId(options.repoId, chunk.contentHash),
            repoId: options.repoId,
            fileId: fileInput.fileId,
            symbolId: resolvedSymbolId,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            text: chunk.text,
            contentHash: chunk.contentHash,
          });
        }
      }

      for (const [hash, existing] of existingForFile.entries()) {
        if (!seenHashes.has(hash)) {
          toDeleteIds.push(existing.id);
        }
      }
    }

    if (toDeleteIds.length > 0) {
      for (let i = 0; i < toDeleteIds.length; i += INSERT_BATCH_SIZE) {
        const batch = toDeleteIds.slice(i, i + INSERT_BATCH_SIZE);
        await tx.delete(chunks).where(inArray(chunks.id, batch));
      }
    }

    for (const upd of toUpdateSymbol) {
      await tx.update(chunks).set({ symbolId: upd.symbolId }).where(eq(chunks.id, upd.id));
    }

    if (toInsert.length > 0) {
      for (let i = 0; i < toInsert.length; i += INSERT_BATCH_SIZE) {
        const batch = toInsert.slice(i, i + INSERT_BATCH_SIZE);
        await tx.insert(chunks).values(batch);
      }
    }

    return {
      inserted: toInsert.length,
      kept,
      updated: toUpdateSymbol.length,
      deleted: toDeleteIds.length,
    };
  });
}
