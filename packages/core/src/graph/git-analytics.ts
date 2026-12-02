import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { gitStats as gitStatsTable } from '../db/schema.js';
import type { GraphDbHandle } from './persist-edges.js';

const execFileAsync = promisify(execFile);

export interface GitAnalyticsOptions {
  maxCommits?: number;
  deepenTimeoutMs?: number;
  maxFilesPerCommitForCoChange?: number;
  attemptDeepen?: boolean;
}

export interface FileGitStats {
  path: string;
  churnCommits: number;
  distinctAuthors: number;
  lastChangedAt: Date | null;
  coChange: Record<string, number>;
}

export type GitAnalyticsResult =
  | {
      status: 'available';
      commitCount: number;
      stats: FileGitStats[];
    }
  | {
      status: 'unavailable';
      reason: string;
      stats: [];
    };

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

async function runGit(cloneDir: string, args: string[], timeoutMs = 15_000): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cloneDir, ...args], {
    shell: false,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Computes per-file churn, distinct authors, last-changed timestamp, and co-change pairs
 * from a cloned git repository. If the clone is shallow, attempts a bounded fetch (`--deepen`),
 * and marks analytics unavailable gracefully if history cannot be obtained.
 */
export async function computeGitAnalytics(
  cloneDir: string,
  options: GitAnalyticsOptions = {},
): Promise<GitAnalyticsResult> {
  const maxCommits = Math.max(1, options.maxCommits ?? 100);
  const deepenTimeoutMs = options.deepenTimeoutMs ?? 15_000;
  const maxCoChangeFiles = options.maxFilesPerCommitForCoChange ?? 50;
  const attemptDeepen = options.attemptDeepen ?? true;

  let isShallow = false;
  try {
    const shallowOut = await runGit(cloneDir, ['rev-parse', '--is-shallow-repository']);
    isShallow = shallowOut.trim() === 'true';
  } catch {
    return { status: 'unavailable', reason: 'not_a_git_repository', stats: [] };
  }

  if (isShallow && attemptDeepen && maxCommits > 1) {
    try {
      await runGit(cloneDir, ['fetch', `--deepen=${maxCommits - 1}`, '--no-tags'], deepenTimeoutMs);
      const shallowAfter = await runGit(cloneDir, ['rev-parse', '--is-shallow-repository']);
      isShallow = shallowAfter.trim() === 'true';
    } catch {
      // Deepen failed (e.g., offline or no reachable remote)
    }
  }

  let commitCount = 0;
  try {
    const countOut = await runGit(cloneDir, ['rev-list', '--count', 'HEAD']);
    commitCount = Number.parseInt(countOut.trim(), 10) || 0;
  } catch {
    return { status: 'unavailable', reason: 'git_rev_list_failed', stats: [] };
  }

  if (isShallow && commitCount <= 1) {
    return {
      status: 'unavailable',
      reason: 'shallow_clone_without_history',
      stats: [],
    };
  }

  let logOut = '';
  try {
    logOut = await runGit(cloneDir, [
      'log',
      '-n',
      String(maxCommits),
      '--name-only',
      '--format=__COMMIT__%H|%ae|%aI',
    ]);
  } catch {
    return { status: 'unavailable', reason: 'git_log_failed', stats: [] };
  }

  interface CommitEntry {
    author: string;
    date: Date | null;
    files: string[];
  }

  const commits: CommitEntry[] = [];
  let current: CommitEntry | null = null;

  for (const rawLine of logOut.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (line.startsWith('__COMMIT__')) {
      if (current) commits.push(current);
      const payload = line.slice('__COMMIT__'.length);
      const parts = payload.split('|');
      const author = (parts[1] ?? 'unknown').trim().toLowerCase();
      const dateStr = parts[2] ?? '';
      const parsedDate = dateStr ? new Date(dateStr) : null;
      current = {
        author,
        date: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null,
        files: [],
      };
    } else if (current) {
      current.files.push(normalizePath(line));
    }
  }
  if (current) commits.push(current);

  const fileAgg = new Map<
    string,
    {
      churnCommits: number;
      authors: Set<string>;
      lastChangedAt: Date | null;
      coChange: Map<string, number>;
    }
  >();

  const ensureAgg = (filePath: string) => {
    let entry = fileAgg.get(filePath);
    if (!entry) {
      entry = {
        churnCommits: 0,
        authors: new Set<string>(),
        lastChangedAt: null,
        coChange: new Map<string, number>(),
      };
      fileAgg.set(filePath, entry);
    }
    return entry;
  };

  for (const commit of commits) {
    const uniqueFiles = Array.from(new Set(commit.files)).sort();
    for (const filePath of uniqueFiles) {
      const agg = ensureAgg(filePath);
      agg.churnCommits += 1;
      agg.authors.add(commit.author);
      if (commit.date && (!agg.lastChangedAt || commit.date > agg.lastChangedAt)) {
        agg.lastChangedAt = commit.date;
      }
    }

    if (uniqueFiles.length >= 2 && uniqueFiles.length <= maxCoChangeFiles) {
      for (let i = 0; i < uniqueFiles.length; i++) {
        const a = uniqueFiles[i];
        if (!a) continue;
        const aggA = ensureAgg(a);
        for (let j = 0; j < uniqueFiles.length; j++) {
          if (i === j) continue;
          const b = uniqueFiles[j];
          if (!b) continue;
          aggA.coChange.set(b, (aggA.coChange.get(b) ?? 0) + 1);
        }
      }
    }
  }

  const stats: FileGitStats[] = Array.from(fileAgg.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([filePath, agg]) => ({
      path: filePath,
      churnCommits: agg.churnCommits,
      distinctAuthors: agg.authors.size,
      lastChangedAt: agg.lastChangedAt,
      coChange: Object.fromEntries(
        Array.from(agg.coChange.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      ),
    }));

  return {
    status: 'available',
    commitCount: commits.length,
    stats,
  };
}

export async function persistGitStats(
  db: GraphDbHandle,
  repoId: string,
  fileIdByPath: ReadonlyMap<string, string>,
  analytics: GitAnalyticsResult,
): Promise<{ status: 'available' | 'unavailable'; persisted: number }> {
  if (analytics.status !== 'available') {
    return { status: 'unavailable', persisted: 0 };
  }

  const rowsToInsert = analytics.stats
    .map((stat) => {
      const fileId = fileIdByPath.get(normalizePath(stat.path));
      if (!fileId) return null;
      return {
        repoId,
        fileId,
        churnCommits: stat.churnCommits,
        distinctAuthors: stat.distinctAuthors,
        lastChangedAt: stat.lastChangedAt,
        coChange: stat.coChange,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const insertedCount = await db.transaction(async (tx) => {
    await tx.delete(gitStatsTable).where(eq(gitStatsTable.repoId, repoId));
    if (rowsToInsert.length === 0) {
      return 0;
    }
    const inserted = await tx
      .insert(gitStatsTable)
      .values(rowsToInsert)
      .returning({ id: gitStatsTable.id });
    return inserted.length;
  });

  return { status: 'available', persisted: insertedCount };
}
