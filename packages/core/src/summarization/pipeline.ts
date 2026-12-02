import type { DatabaseClient } from '../db/client.js';
import type { LlmClient } from '../llm/types.js';
import {
  type SummarizeFileInput,
  type SummarizeFileResult,
  summarizeFile,
} from './file-summarizer.js';
import { type SummarizeModuleResult, summarizeModule } from './module-summarizer.js';
import type { SummaryBudgetGuard } from './symbol-summarizer.js';
import { type SummarizeSystemResult, summarizeSystem } from './system-summarizer.js';

export interface RepoModuleInput {
  moduleId: string;
  directoryHint: string;
  memberFileIds: readonly string[];
}

export interface RepoFileInput extends SummarizeFileInput {
  centrality: number;
}

export interface SummarizeRepoInput {
  repoId: string;
  repoName: string;
  languages: readonly string[];
  packageRoots: readonly string[];
  entrypoints: readonly string[];
  files: readonly RepoFileInput[];
  modules: readonly RepoModuleInput[];
}

export interface SummarizeRepoOptions {
  input: SummarizeRepoInput;
  llm: LlmClient;
  budgetGuard?: SummaryBudgetGuard;
  promptsDir?: string;
}

export interface SummarizeRepoResult {
  fileResults: Map<string, SummarizeFileResult>;
  moduleResults: Map<string, SummarizeModuleResult>;
  systemResult: SummarizeSystemResult;
  partial: boolean;
  llmCallsMade: number;
  cacheHits: number;
}

/**
 * Runs the bottom-up Merkle-hashed summarization pipeline (`file -> module -> system`),
 * ordering files by descending centrality so high-importance files are summarized first
 * if a budget guard is active.
 */
export async function summarizeRepository(
  db: DatabaseClient['db'],
  options: SummarizeRepoOptions,
): Promise<SummarizeRepoResult> {
  const { input } = options;
  const fileResults = new Map<string, SummarizeFileResult>();
  const moduleResults = new Map<string, SummarizeModuleResult>();

  // Sort files by descending centrality so most important files get budget priority
  const orderedFiles = [...input.files].sort(
    (a, b) => b.centrality - a.centrality || a.filePath.localeCompare(b.filePath),
  );

  let llmCallsMade = 0;
  let cacheHits = 0;
  let partial = false;

  for (const file of orderedFiles) {
    const res = await summarizeFile(db, {
      input: file,
      llm: options.llm,
      ...(options.budgetGuard ? { budgetGuard: options.budgetGuard } : {}),
      ...(options.promptsDir ? { promptsDir: options.promptsDir } : {}),
    });
    fileResults.set(file.fileId, res);
    if (res.cacheHit) {
      cacheHits++;
    } else if (!res.skipped && !res.degraded) {
      llmCallsMade++;
    }
    if (res.degraded) {
      partial = true;
    }
  }

  const fileById = new Map(input.files.map((f) => [f.fileId, f]));
  const usedModuleNames = new Set<string>();

  for (const mod of input.modules) {
    const memberFiles = mod.memberFileIds
      .map((fid) => {
        const f = fileById.get(fid);
        const fRes = fileResults.get(fid);
        if (!f || !fRes) {
          return null;
        }
        return {
          fileId: f.fileId,
          path: f.filePath,
          centrality: f.centrality,
          summaryText: fRes.summary.purpose,
          summaryHash: fRes.inputHash,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const modRes = await summarizeModule(db, {
      input: {
        repoId: input.repoId,
        moduleId: mod.moduleId,
        directoryHint: mod.directoryHint,
        memberFiles,
      },
      llm: options.llm,
      usedNames: usedModuleNames,
      ...(options.budgetGuard ? { budgetGuard: options.budgetGuard } : {}),
      ...(options.promptsDir ? { promptsDir: options.promptsDir } : {}),
    });

    moduleResults.set(mod.moduleId, modRes);
    if (modRes.cacheHit) {
      cacheHits++;
    } else if (!modRes.degraded) {
      llmCallsMade++;
    }
    if (modRes.degraded) {
      partial = true;
    }
  }

  const systemModules = input.modules
    .map((mod) => {
      const modRes = moduleResults.get(mod.moduleId);
      if (!modRes) {
        return null;
      }
      return {
        moduleId: mod.moduleId,
        name: modRes.summary.name,
        summaryText: modRes.summary.summary,
        summaryHash: modRes.inputHash,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const systemResult = await summarizeSystem(db, {
    input: {
      repoId: input.repoId,
      repoName: input.repoName,
      languages: input.languages,
      packageRoots: input.packageRoots,
      entrypoints: input.entrypoints,
      modules: systemModules,
    },
    llm: options.llm,
    ...(options.budgetGuard ? { budgetGuard: options.budgetGuard } : {}),
    ...(options.promptsDir ? { promptsDir: options.promptsDir } : {}),
  });

  if (systemResult.cacheHit) {
    cacheHits++;
  } else if (!systemResult.degraded) {
    llmCallsMade++;
  }
  if (systemResult.degraded) {
    partial = true;
  }

  return {
    fileResults,
    moduleResults,
    systemResult,
    partial,
    llmCallsMade,
    cacheHits,
  };
}
