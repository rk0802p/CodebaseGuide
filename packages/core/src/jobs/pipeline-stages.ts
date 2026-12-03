import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { chunkFile } from '../chunking/chunker.js';
import { embedRepoChunks } from '../chunking/embed-chunks.js';
import { type FileChunksInput, persistChunks } from '../chunking/persist-chunks.js';
import type { AppLimits } from '../config.js';
import type { AppDatabase } from '../db/client.js';
import { getFilesByRepo } from '../db/repositories.js';
import {
  files as filesTable,
  modules as modulesTable,
  repos,
  symbols as symbolsTable,
} from '../db/schema.js';
import { type FileCallsInput, type SymbolNodeInput, resolveCalls } from '../graph/call-resolver.js';
import { computeFileCentrality, persistFileCentrality } from '../graph/centrality.js';
import { clusterFilesIntoModules, persistModules } from '../graph/clustering.js';
import { type FileImportsInput, buildImportEdges } from '../graph/import-edges.js';
import { ImportResolver } from '../graph/import-resolver.js';
import { persistCallEdges, persistRepoEdgesByKind } from '../graph/persist-edges.js';
import { type FileTestLinkInput, buildTestLinks } from '../graph/test-links.js';
import { type IngestSummary, ingestRepository } from '../ingestion/ingest-repo.js';
import { readFromContentStore } from '../ingestion/persist-files.js';
import type { Embedder } from '../llm/embedder.js';
import type { LlmClient } from '../llm/types.js';
import { parseFilesBatch } from '../parsing/orchestrator.js';
import {
  type PersistParsedRepoSummary,
  persistParsedRepoFiles,
} from '../parsing/persist-symbols.js';
import type { SupportedParseLanguage } from '../parsing/types.js';
import { populateChunkTsvectors } from '../retrieval/fts.js';
import { JobBudgetGuard } from '../summarization/budget.js';
import {
  type RepoFileInput,
  type RepoModuleInput,
  type SummarizeRepoResult,
  summarizeRepository,
} from '../summarization/pipeline.js';
import type { StageContext, StageHandler, StageHandlers } from './worker-runner.js';

const PARSE_SUPPORTED_LANGUAGES = new Set<string>([
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'python',
]);

function isSupportedParseLanguage(lang: string): lang is SupportedParseLanguage {
  return PARSE_SUPPORTED_LANGUAGES.has(lang);
}

export interface PipelineRuntimeDeps {
  db: AppDatabase;
  contentStoreDir: string;
  cloneRootDir?: string;
  limits?: Partial<AppLimits>;
  embedder: Embedder;
  expectedEmbeddingDim?: number;
  llm: LlmClient;
  promptsDir?: string;
  allowLocalPathForTests?: boolean;
  onPlanStage?: StageHandler;
  onVerifyStage?: StageHandler;
}

export interface GraphingStageSummary {
  importEdges: number;
  callEdges: number;
  testEdges: number;
  modulesPersisted: number;
}

export interface IndexingStageSummary {
  chunksInserted: number;
  chunksKept: number;
  chunksDeleted: number;
  chunksEmbedded: number;
  tsvectorsUpdated: number;
}

/**
 * Stage 1 (`cloning`): safely clones the repository, pins SHA & branch, walks files,
 * and persists files + content store idempotently for `repoId`.
 */
export async function runCloningStage(options: {
  db: AppDatabase;
  repoId: string;
  repoUrl: string;
  contentStoreDir: string;
  cloneRootDir?: string;
  limits?: Partial<AppLimits>;
  allowLocalPathForTests?: boolean;
}): Promise<IngestSummary> {
  return ingestRepository({
    db: options.db,
    url: options.repoUrl,
    existingRepoId: options.repoId,
    contentStoreDir: options.contentStoreDir,
    ...(options.cloneRootDir !== undefined ? { cloneRootDir: options.cloneRootDir } : {}),
    ...(options.limits !== undefined ? { limits: options.limits } : {}),
    ...(options.allowLocalPathForTests ? { allowLocalPathForTests: true } : {}),
  });
}

/**
 * Stage 2 (`parsing`): parses supported source files from the content store and
 * persists symbols idempotently.
 */
export async function runParsingStage(options: {
  db: AppDatabase;
  repoId: string;
  contentStoreDir: string;
  limits?: Partial<AppLimits>;
}): Promise<PersistParsedRepoSummary> {
  return persistParsedRepoFiles({
    db: options.db,
    repoId: options.repoId,
    contentStoreDir: options.contentStoreDir,
    ...(options.limits?.parseTimeoutMs !== undefined
      ? { timeoutMs: options.limits.parseTimeoutMs }
      : {}),
  });
}

/**
 * Stage 3 (`graphing`): builds import, call, and test edges, computes PageRank
 * file centrality, and clusters files into modules idempotently.
 */
export async function runGraphingStage(options: {
  db: AppDatabase;
  repoId: string;
  contentStoreDir: string;
  limits?: Partial<AppLimits>;
}): Promise<GraphingStageSummary> {
  const repoFiles = await getFilesByRepo(options.db, options.repoId);
  if (repoFiles.length === 0) {
    return { importEdges: 0, callEdges: 0, testEdges: 0, modulesPersisted: 0 };
  }

  const fileIds = repoFiles.map((f) => f.id);
  const symbolRows = await options.db
    .select()
    .from(symbolsTable)
    .where(inArray(symbolsTable.fileId, fileIds));

  const symbolsByFileId = new Map<string, SymbolNodeInput[]>();
  const filePathById = new Map(repoFiles.map((f) => [f.id, f.path]));

  for (const row of symbolRows) {
    const filePath = filePathById.get(row.fileId) ?? '';
    const list = symbolsByFileId.get(row.fileId) ?? [];
    list.push({
      symbolId: row.id,
      fileId: row.fileId,
      filePath,
      name: row.name,
      qualifiedName: row.qualifiedName,
      kind: row.kind as SymbolNodeInput['kind'],
      exported: row.exported,
    });
    symbolsByFileId.set(row.fileId, list);
  }

  const parseInputs: Array<{ path: string; language: string; source: string }> = [];
  const fileByPath = new Map(repoFiles.map((f) => [f.path, f]));

  for (const file of repoFiles) {
    if (!isSupportedParseLanguage(file.language)) {
      continue;
    }
    const source = await readFromContentStore(options.contentStoreDir, file.contentHash);
    parseInputs.push({ path: file.path, language: file.language, source });
  }

  const batchSummary = await parseFilesBatch({
    files: parseInputs,
    ...(options.limits?.parseTimeoutMs !== undefined
      ? { timeoutMs: options.limits.parseTimeoutMs }
      : {}),
  });

  const resolver = new ImportResolver({
    repoFiles: repoFiles.map((f) => f.path),
  });

  const importInputs: FileImportsInput[] = [];
  const callInputs: FileCallsInput[] = [];
  const testInputs: FileTestLinkInput[] = [];

  for (const outcome of batchSummary.outcomes) {
    const fileRow = fileByPath.get(outcome.path);
    if (!fileRow || !isSupportedParseLanguage(outcome.language)) {
      continue;
    }
    const fileSymbols = symbolsByFileId.get(fileRow.id) ?? [];
    importInputs.push({
      fileId: fileRow.id,
      path: fileRow.path,
      language: outcome.language,
      imports: outcome.imports,
    });
    callInputs.push({
      fileId: fileRow.id,
      path: fileRow.path,
      language: outcome.language,
      symbols: fileSymbols,
      imports: outcome.imports,
      calls: outcome.calls,
    });
    testInputs.push({
      fileId: fileRow.id,
      path: fileRow.path,
      language: outcome.language,
      isTest: fileRow.isTest,
      imports: outcome.imports,
      symbols: fileSymbols,
    });
  }

  const importResult = buildImportEdges(options.repoId, importInputs, resolver);
  const persistedImports = await persistRepoEdgesByKind(
    options.db,
    options.repoId,
    'imports',
    importResult.edges,
  );

  const resolvedCalls = resolveCalls(callInputs, resolver);
  const persistedCalls = await persistCallEdges(options.db, options.repoId, resolvedCalls);

  const testEdges = buildTestLinks(options.repoId, testInputs, resolver);
  const persistedTests = await persistRepoEdgesByKind(
    options.db,
    options.repoId,
    'tests',
    testEdges,
  );

  const fileGraphEdges = importResult.edges
    .filter((e) => e.srcType === 'file' && e.dstType === 'file')
    .map((e) => ({ srcFileId: e.srcId, dstFileId: e.dstId, weight: 1 }));

  const centralityMap = computeFileCentrality({
    files: repoFiles.map((f) => ({
      fileId: f.id,
      path: f.path,
      isTest: f.isTest,
      isGenerated: f.isGenerated,
    })),
    edges: fileGraphEdges,
  });

  await persistFileCentrality(options.db, options.repoId, centralityMap);

  const clusters = clusterFilesIntoModules(
    repoFiles.map((f) => ({
      fileId: f.id,
      path: f.path,
      centrality: centralityMap.get(f.id) ?? 0,
    })),
    fileGraphEdges,
  );

  const modulesPersisted = await persistModules(options.db, options.repoId, clusters);

  return {
    importEdges: persistedImports.inserted,
    callEdges: persistedCalls.inserted,
    testEdges: persistedTests.inserted,
    modulesPersisted,
  };
}

/**
 * Stage 4 (`indexing`): chunks files, persists chunks idempotently, embeds missing
 * chunks, and populates Postgres FTS `tsvector`s.
 */
export async function runIndexingStage(options: {
  db: AppDatabase;
  repoId: string;
  contentStoreDir: string;
  embedder: Embedder;
  expectedEmbeddingDim?: number;
}): Promise<IndexingStageSummary> {
  const repoFiles = await getFilesByRepo(options.db, options.repoId);
  if (repoFiles.length === 0) {
    return {
      chunksInserted: 0,
      chunksKept: 0,
      chunksDeleted: 0,
      chunksEmbedded: 0,
      tsvectorsUpdated: 0,
    };
  }

  const fileIds = repoFiles.map((f) => f.id);
  const symbolRows = await options.db
    .select()
    .from(symbolsTable)
    .where(inArray(symbolsTable.fileId, fileIds));

  const symbolsByFileId = new Map<string, typeof symbolRows>();
  for (const sym of symbolRows) {
    const list = symbolsByFileId.get(sym.fileId) ?? [];
    list.push(sym);
    symbolsByFileId.set(sym.fileId, list);
  }

  const fileChunksInputs: FileChunksInput[] = [];
  for (const file of repoFiles) {
    const content = await readFromContentStore(options.contentStoreDir, file.contentHash);
    const fileSyms = symbolsByFileId.get(file.id) ?? [];
    const symbolIdByQualifiedName = new Map(fileSyms.map((s) => [s.qualifiedName, s.id]));

    const generated = await chunkFile({
      filePath: file.path,
      language: file.language,
      source: content,
    });

    fileChunksInputs.push({
      fileId: file.id,
      chunks: generated,
      symbolIdByQualifiedName,
    });
  }

  const persistSummary = await persistChunks(options.db, {
    repoId: options.repoId,
    files: fileChunksInputs,
  });

  const embedSummary = await embedRepoChunks(options.db, {
    repoId: options.repoId,
    embedder: options.embedder,
    ...(options.expectedEmbeddingDim !== undefined
      ? { expectedDim: options.expectedEmbeddingDim }
      : {}),
  });

  const tsvectorsUpdated = await populateChunkTsvectors(options.db, { repoId: options.repoId });

  return {
    chunksInserted: persistSummary.inserted,
    chunksKept: persistSummary.kept,
    chunksDeleted: persistSummary.deleted,
    chunksEmbedded: embedSummary.embedded,
    tsvectorsUpdated,
  };
}

/**
 * Stage 5 (`summarizing`): runs Merkle-cached hierarchical summarization
 * (`file -> module -> system`) under the per-job budget guard.
 */
export async function runSummarizingStage(options: {
  db: AppDatabase;
  repoId: string;
  contentStoreDir: string;
  llm: LlmClient;
  limits?: Partial<AppLimits>;
  promptsDir?: string;
}): Promise<SummarizeRepoResult> {
  const [repoRow] = await options.db
    .select()
    .from(repos)
    .where(eq(repos.id, options.repoId))
    .limit(1);
  if (!repoRow) {
    throw new Error(`Repo not found: ${options.repoId}`);
  }

  const repoFiles = await getFilesByRepo(options.db, options.repoId);
  const fileIds = repoFiles.map((f) => f.id);
  const symbolRows =
    fileIds.length > 0
      ? await options.db.select().from(symbolsTable).where(inArray(symbolsTable.fileId, fileIds))
      : [];
  const moduleRows = await options.db
    .select()
    .from(modulesTable)
    .where(eq(modulesTable.repoId, options.repoId));

  const symbolsByFileId = new Map<string, typeof symbolRows>();
  for (const sym of symbolRows) {
    const list = symbolsByFileId.get(sym.fileId) ?? [];
    list.push(sym);
    symbolsByFileId.set(sym.fileId, list);
  }

  const languagesSet = new Set<string>();
  const fileInputs: RepoFileInput[] = [];
  for (const file of repoFiles) {
    languagesSet.add(file.language);
    const syms = symbolsByFileId.get(file.id) ?? [];
    fileInputs.push({
      repoId: options.repoId,
      fileId: file.id,
      filePath: file.path,
      language: file.language,
      sizeBytes: file.sizeBytes,
      lineCount: file.lineCount,
      contentHash: file.contentHash,
      centrality: file.centrality,
      symbols: syms.map((s) => ({
        qualifiedName: s.qualifiedName,
        kind: s.kind,
        signature: s.signature ?? '',
        exported: s.exported,
      })),
      imports: [],
    });
  }

  const fileById = new Map(repoFiles.map((f) => [f.id, f]));
  const moduleInputs: RepoModuleInput[] = moduleRows.map((m) => {
    const firstPath = m.memberFileIds
      .map((id) => fileById.get(id)?.path)
      .filter((p): p is string => Boolean(p))
      .sort()[0];
    const dir = firstPath ? path.posix.dirname(firstPath) : 'root';
    return {
      moduleId: m.id,
      directoryHint: dir === '.' ? 'root' : dir,
      memberFileIds: m.memberFileIds,
    };
  });

  const budgetGuard = new JobBudgetGuard({
    maxCalls: 500,
    maxTokens: options.limits?.perJobLlmTokenBudget ?? 500_000,
  });

  return summarizeRepository(options.db, {
    input: {
      repoId: options.repoId,
      repoName: `${repoRow.owner}/${repoRow.name}`,
      languages: Array.from(languagesSet).sort(),
      packageRoots: ['.'],
      entrypoints: [],
      files: fileInputs,
      modules: moduleInputs,
    },
    llm: options.llm,
    budgetGuard,
    ...(options.promptsDir !== undefined ? { promptsDir: options.promptsDir } : {}),
  });
}

/**
 * Builds the 7 `StageHandlers` for `runJobPipeline` / `startWorkerConsumer`
 * from concrete runtime dependencies.
 */
export function createPipelineStageHandlers(deps: PipelineRuntimeDeps): StageHandlers {
  return {
    cloning: async (ctx: StageContext) => {
      await runCloningStage({
        db: deps.db,
        repoId: ctx.payload.repoId,
        repoUrl: ctx.payload.repoUrl,
        contentStoreDir: deps.contentStoreDir,
        ...(deps.cloneRootDir !== undefined ? { cloneRootDir: deps.cloneRootDir } : {}),
        ...(deps.limits !== undefined ? { limits: deps.limits } : {}),
        ...(deps.allowLocalPathForTests ? { allowLocalPathForTests: true } : {}),
      });
    },
    parsing: async (ctx: StageContext) => {
      await runParsingStage({
        db: deps.db,
        repoId: ctx.payload.repoId,
        contentStoreDir: deps.contentStoreDir,
        ...(deps.limits !== undefined ? { limits: deps.limits } : {}),
      });
    },
    graphing: async (ctx: StageContext) => {
      await runGraphingStage({
        db: deps.db,
        repoId: ctx.payload.repoId,
        contentStoreDir: deps.contentStoreDir,
        ...(deps.limits !== undefined ? { limits: deps.limits } : {}),
      });
    },
    indexing: async (ctx: StageContext) => {
      await runIndexingStage({
        db: deps.db,
        repoId: ctx.payload.repoId,
        contentStoreDir: deps.contentStoreDir,
        embedder: deps.embedder,
        ...(deps.expectedEmbeddingDim !== undefined
          ? { expectedEmbeddingDim: deps.expectedEmbeddingDim }
          : {}),
      });
    },
    summarizing: async (ctx: StageContext) => {
      await runSummarizingStage({
        db: deps.db,
        repoId: ctx.payload.repoId,
        contentStoreDir: deps.contentStoreDir,
        llm: deps.llm,
        ...(deps.limits !== undefined ? { limits: deps.limits } : {}),
        ...(deps.promptsDir !== undefined ? { promptsDir: deps.promptsDir } : {}),
      });
    },
    planning: async (ctx: StageContext) => {
      if (deps.onPlanStage) {
        await deps.onPlanStage(ctx);
      }
    },
    verifying: async (ctx: StageContext) => {
      if (deps.onVerifyStage) {
        await deps.onVerifyStage(ctx);
      }
    },
  };
}
