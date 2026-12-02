import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AppDatabase } from '../db/client.js';
import { deleteFilesByPaths, getFilesByRepo, upsertFiles } from '../db/repositories.js';
import { AppError } from '../errors.js';
import type { WalkedFile } from './file-walker.js';
import { detectLanguage, isTestFile } from './language-detect.js';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_CONTENT_STORE_DIR = resolve(process.cwd(), '.content-store');

/**
 * Thrown when a content-store hash or lookup is invalid or missing.
 */
export class ContentStoreError extends AppError {
  public constructor(message: string, options?: ErrorOptions) {
    super('NOT_FOUND', message, options);
  }
}

/**
 * Summary of an idempotent file-persistence pass.
 */
export interface PersistFilesSummary {
  /** Total files upserted in this pass. */
  upsertedCount: number;
  /** Paths newly added since the previous ingest. */
  addedPaths: string[];
  /** Paths whose `contentHash` changed since the previous ingest. */
  changedPaths: string[];
  /** Paths whose `contentHash` was unchanged. */
  unchangedPaths: string[];
  /** Paths present in the DB previously that were removed from the repo. */
  removedPaths: string[];
}

function getContentObjectPath(contentStoreDir: string, contentHash: string): string {
  const normalizedHash = contentHash.toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalizedHash)) {
    throw new ContentStoreError(`Invalid SHA-256 content hash: ${contentHash}`);
  }
  const shard = normalizedHash.slice(0, 2);
  return join(resolve(contentStoreDir), shard, normalizedHash);
}

/**
 * Writes file text to the content-addressed disk store keyed by SHA-256 hash.
 * Skips writing if the object already exists.
 *
 * @param contentStoreDir - Root directory for content-addressed blobs.
 * @param contentHash - 64-character SHA-256 hex digest.
 * @param content - UTF-8 file text.
 * @returns Absolute path to the stored blob.
 */
export async function writeToContentStore(
  contentStoreDir: string,
  contentHash: string,
  content: string,
): Promise<string> {
  const objectPath = getContentObjectPath(contentStoreDir, contentHash);
  if (existsSync(objectPath)) {
    return objectPath;
  }
  await mkdir(join(resolve(contentStoreDir), contentHash.toLowerCase().slice(0, 2)), {
    recursive: true,
  });
  await writeFile(objectPath, content, 'utf8');
  return objectPath;
}

/**
 * Reads file text from the content-addressed disk store by SHA-256 hash.
 *
 * @param contentStoreDir - Root directory for content-addressed blobs.
 * @param contentHash - 64-character SHA-256 hex digest.
 * @returns Stored UTF-8 file text.
 * @throws {ContentStoreError} When the hash is invalid or the blob does not exist.
 */
export async function readFromContentStore(
  contentStoreDir: string,
  contentHash: string,
): Promise<string> {
  const objectPath = getContentObjectPath(contentStoreDir, contentHash);
  try {
    return await readFile(objectPath, 'utf8');
  } catch (err) {
    throw new ContentStoreError(`Content blob not found for hash ${contentHash}`, { cause: err });
  }
}

/**
 * Persists walked repository files idempotently to Postgres (`files` table)
 * and the disk content store, returning added/changed/unchanged/removed path sets.
 *
 * @param db - Drizzle database handle.
 * @param repoId - Owning repository UUID.
 * @param walkedFiles - Kept files from `walkRepoFiles`.
 * @param contentStoreDir - Disk directory for content-addressed file blobs.
 * @returns Persistence diff summary.
 */
export async function persistIngestedFiles(
  db: AppDatabase,
  repoId: string,
  walkedFiles: readonly WalkedFile[],
  contentStoreDir: string = DEFAULT_CONTENT_STORE_DIR,
): Promise<PersistFilesSummary> {
  const existingRows = await getFilesByRepo(db, repoId);
  const existingByPath = new Map<string, string>();
  for (const row of existingRows) {
    existingByPath.set(row.path, row.contentHash);
  }

  const addedPaths: string[] = [];
  const changedPaths: string[] = [];
  const unchangedPaths: string[] = [];
  const seenPaths = new Set<string>();
  const writtenHashes = new Set<string>();

  const upsertInputs = [];

  for (const file of walkedFiles) {
    seenPaths.add(file.relativePath);
    const prevHash = existingByPath.get(file.relativePath);
    if (prevHash === undefined) {
      addedPaths.push(file.relativePath);
    } else if (prevHash !== file.contentHash) {
      changedPaths.push(file.relativePath);
    } else {
      unchangedPaths.push(file.relativePath);
    }

    if (!writtenHashes.has(file.contentHash)) {
      await writeToContentStore(contentStoreDir, file.contentHash, file.content);
      writtenHashes.add(file.contentHash);
    }

    upsertInputs.push({
      path: file.relativePath,
      language: detectLanguage(file.relativePath, file.content),
      sizeBytes: file.sizeBytes,
      lineCount: file.lineCount,
      contentHash: file.contentHash,
      isTest: isTestFile(file.relativePath),
      isGenerated: false,
    });
  }

  const removedPaths: string[] = [];
  for (const prevPath of existingByPath.keys()) {
    if (!seenPaths.has(prevPath)) {
      removedPaths.push(prevPath);
    }
  }
  removedPaths.sort();

  const upserted = await upsertFiles(db, repoId, upsertInputs);
  if (removedPaths.length > 0) {
    await deleteFilesByPaths(db, repoId, removedPaths);
  }

  return {
    upsertedCount: upserted.length,
    addedPaths,
    changedPaths,
    unchangedPaths,
    removedPaths,
  };
}
