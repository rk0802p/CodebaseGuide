import type { AppLimits } from '../config.js';
import type { AppDatabase } from '../db/client.js';
import { createRepo, updateRepoPin, updateRepoStatus } from '../db/repositories.js';
import { AppError } from '../errors.js';
import { type SkipReason, walkRepoFiles } from './file-walker.js';
import { resolveCloneRefInfo } from './git-ref.js';
import { type DetectedLanguage, detectLanguage } from './language-detect.js';
import { type PersistFilesSummary, persistIngestedFiles } from './persist-files.js';
import { parseRepoUrl } from './repo-url.js';
import { safeClone } from './safe-clone.js';
import { type PackageRoot, detectWorkspaces } from './workspace-detect.js';

/**
 * Options for running the full repository ingestion pipeline (Steps 4.1–4.8).
 */
export interface IngestRepositoryOptions {
  /** Drizzle database handle. */
  db: AppDatabase;
  /** GitHub repository URL (or local bare repo path when `allowLocalPathForTests` is set). */
  url: string;
  /** Optional subdirectory to restrict ingestion to. */
  subpath?: string;
  /** Optional limits overriding defaults. */
  limits?: Partial<AppLimits>;
  /** Optional directory for `.clones/<uuid>`. */
  cloneRootDir?: string;
  /** Optional directory for content-addressed file blobs. */
  contentStoreDir?: string;
  /** Test-only flag allowing a local bare repo path instead of `https://github.com/...`. */
  allowLocalPathForTests?: boolean;
  /** Optional existing repo row UUID to update instead of inserting a new repo row. */
  existingRepoId?: string;
}

/**
 * Summary returned after ingesting a repository.
 */
export interface IngestSummary {
  repoId: string;
  owner: string;
  repo: string;
  canonicalUrl: string;
  indexedSha: string;
  shortSha: string;
  defaultBranch: string;
  filesKept: number;
  totalKeptBytes: number;
  skippedCounts: Record<SkipReason, number>;
  languages: Record<DetectedLanguage, number>;
  packages: PackageRoot[];
  persistSummary: PersistFilesSummary;
}

function createEmptyLanguageCounts(): Record<DetectedLanguage, number> {
  return {
    typescript: 0,
    tsx: 0,
    javascript: 0,
    jsx: 0,
    python: 0,
    other: 0,
  };
}

/**
 * Executes Steps 4.1–4.8 end-to-end: validates URL, shallow-clones safely,
 * pins commit SHA & default branch, walks & filters files, detects languages
 * and workspace roots, persists files + content store idempotently, and cleans up `.clones/`.
 *
 * @param options - Ingestion options and database handle.
 * @returns Structured `IngestSummary`.
 */
export async function ingestRepository(options: IngestRepositoryOptions): Promise<IngestSummary> {
  let owner: string;
  let repo: string;
  let canonicalUrl: string;
  let cloneSource: string;
  let ref: string | undefined;

  if (options.allowLocalPathForTests) {
    owner = 'local-fixture';
    repo = 'fixture-repo';
    canonicalUrl = options.url;
    cloneSource = options.url;
  } else {
    const parsed = parseRepoUrl(options.url);
    owner = parsed.owner;
    repo = parsed.repo;
    canonicalUrl = parsed.canonicalUrl;
    cloneSource = parsed.canonicalUrl;
    ref = parsed.ref;
  }

  let repoId: string;
  if (options.existingRepoId) {
    await updateRepoStatus(options.db, options.existingRepoId, 'cloning');
    repoId = options.existingRepoId;
  } else {
    const repoRow = await createRepo(options.db, {
      url: canonicalUrl,
      owner,
      name: repo,
      status: 'cloning',
    });
    repoId = repoRow.id;
  }

  const maxRepoSizeBytes = (options.limits?.maxRepoSizeMb ?? 200) * 1024 * 1024;
  const timeoutMs = options.limits?.cloneTimeoutMs ?? 60_000;
  const maxFileBytes = options.limits?.maxFileBytes ?? 524_288;
  const maxFileCount = options.limits?.maxFileCount ?? 10_000;

  try {
    const cloned = await safeClone(cloneSource, {
      ...(ref !== undefined ? { ref } : {}),
      ...(options.cloneRootDir !== undefined ? { cloneRootDir: options.cloneRootDir } : {}),
      timeoutMs,
      maxRepoSizeBytes,
      ...(options.allowLocalPathForTests ? { allowLocalPath: true } : {}),
    });

    try {
      const refInfo = await resolveCloneRefInfo(cloned.cloneDir, ref);
      await updateRepoPin(options.db, repoId, {
        indexedSha: refInfo.indexedSha,
        defaultBranch: refInfo.defaultBranch,
      });

      const walkReport = await walkRepoFiles(cloned.cloneDir, {
        maxFileBytes,
        maxFileCount,
        maxTotalBytes: maxRepoSizeBytes,
        ...(options.subpath !== undefined ? { subpath: options.subpath } : {}),
      });

      const workspaces = detectWorkspaces(walkReport.files);
      const persistSummary = await persistIngestedFiles(
        options.db,
        repoId,
        walkReport.files,
        options.contentStoreDir,
      );

      await updateRepoStatus(options.db, repoId, 'ingested');

      const languages = createEmptyLanguageCounts();
      for (const file of walkReport.files) {
        const lang = detectLanguage(file.relativePath, file.content);
        languages[lang]++;
      }

      return {
        repoId,
        owner,
        repo,
        canonicalUrl,
        indexedSha: refInfo.indexedSha,
        shortSha: refInfo.shortSha,
        defaultBranch: refInfo.defaultBranch,
        filesKept: walkReport.totalKept,
        totalKeptBytes: walkReport.totalKeptBytes,
        skippedCounts: walkReport.skippedCounts,
        languages,
        packages: workspaces.packages,
        persistSummary,
      };
    } finally {
      await cloned.cleanup();
    }
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'INGEST_FAILED';
    await updateRepoStatus(options.db, repoId, 'failed', code).catch(() => undefined);
    throw err;
  }
}

/**
 * Formats an `IngestSummary` into a human-readable CLI report.
 *
 * @param summary - Completed ingestion summary.
 * @returns Multi-line formatted summary text.
 */
export function formatIngestSummary(summary: IngestSummary): string {
  const lines: string[] = [
    `Repository: ${summary.owner}/${summary.repo} (${summary.canonicalUrl})`,
    `Repo ID:    ${summary.repoId}`,
    `Branch/SHA: ${summary.defaultBranch} @ ${summary.shortSha} (${summary.indexedSha})`,
    `Files kept: ${summary.filesKept} (${summary.totalKeptBytes} bytes)`,
    '',
    'Skipped by reason:',
  ];

  for (const [reason, count] of Object.entries(summary.skippedCounts)) {
    if (count > 0) {
      lines.push(`  - ${reason}: ${count}`);
    }
  }

  lines.push('', 'Languages:');
  for (const [lang, count] of Object.entries(summary.languages)) {
    if (count > 0) {
      lines.push(`  - ${lang}: ${count}`);
    }
  }

  lines.push('', 'Package roots:');
  for (const pkg of summary.packages) {
    lines.push(`  - ${pkg.name} (${pkg.ecosystem}) -> ${pkg.rootPath}`);
  }

  return lines.join('\n');
}
