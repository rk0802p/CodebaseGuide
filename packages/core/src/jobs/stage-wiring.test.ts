import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { chunks, edges, files, modules, summaries, symbols } from '../db/schema.js';
import { FakeEmbedder } from '../llm/fake.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../llm/types.js';
import { createJob, getJobById, transitionJob } from './job-store.js';
import {
  createPipelineStageHandlers,
  runCloningStage,
  runGraphingStage,
  runIndexingStage,
  runParsingStage,
  runSummarizingStage,
} from './pipeline-stages.js';
import { type ActiveExecutionStage, runJobPipeline } from './worker-runner.js';

async function createBareFixtureRepo(baseDir: string): Promise<string> {
  const workDir = path.join(baseDir, 'work');
  const bareDir = path.join(baseDir, 'bare.git');
  await fs.mkdir(path.join(workDir, 'src'), { recursive: true });

  await fs.writeFile(
    path.join(workDir, 'package.json'),
    JSON.stringify({ name: 'mini-app', version: '1.0.0' }, null, 2),
  );
  await fs.writeFile(
    path.join(workDir, 'src', 'math.ts'),
    ['export function add(a: number, b: number): number {', '  return a + b;', '}', ''].join('\n'),
  );
  await fs.writeFile(
    path.join(workDir, 'src', 'index.ts'),
    [
      "import { add } from './math.js';",
      'export function run(): number {',
      '  return add(1, 2);',
      '}',
      '',
    ].join('\n'),
  );

  execFileSync('git', ['init', '-b', 'main'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: workDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workDir, stdio: 'ignore' });
  execFileSync('git', ['clone', '--bare', workDir, bareDir], { stdio: 'ignore' });
  return bareDir;
}

function createScriptedSummaryLlm(): LlmClient {
  return {
    chat: async (req: LlmChatRequest): Promise<LlmChatResponse> => {
      const text = `${req.system ?? ''}\n${req.messages.map((m) => m.content).join('\n')}`;
      let responseText: string;
      if (text.includes('topModules') || text.includes('architectureStyle')) {
        responseText = JSON.stringify({
          purpose: 'Mini app performs arithmetic operations.',
          architectureStyle: 'Modular TypeScript',
          topModules: [{ name: 'Core Math', role: 'Provides arithmetic helpers' }],
          techStack: ['TypeScript'],
          mentions: ['src/index.ts', 'src/math.ts'],
        });
      } else if (text.includes('responsibilities') || text.includes('Directory hint')) {
        responseText = JSON.stringify({
          name: 'Core Math',
          summary: 'Provides add and run helpers.',
          responsibilities: ['Arithmetic helpers'],
          mentions: ['src/index.ts', 'src/math.ts'],
        });
      } else {
        responseText = JSON.stringify({
          purpose: 'Implements arithmetic helper functions.',
          keyExports: ['add', 'run'],
          dependencies: [],
          mentions: ['add'],
        });
      }
      return {
        text: responseText,
        provider: 'fake-llm',
        model: 'fake-summary-v1',
        usage: { inputTokens: 100, outputTokens: 50 },
      };
    },
  };
}

describe('Stage wiring idempotency and crash-resume', () => {
  let dbHandle: DatabaseClient;
  let testDbUrl: string;
  let tempRoot: string;

  beforeAll(async () => {
    const config = loadConfig();
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for stage-wiring tests');
    }
    testDbUrl = config.testDatabaseUrl;
    dbHandle = createDb(testDbUrl);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codetour-stage-wiring-'));
  });

  beforeEach(async () => {
    await resetTestDatabase(testDbUrl);
  });

  afterAll(async () => {
    await dbHandle.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('allows re-running any single stage idempotently with identical persisted data', async () => {
    const bareRepo = await createBareFixtureRepo(path.join(tempRoot, 'idempotent-repo'));
    const contentStoreDir = path.join(tempRoot, 'content-idempotent');
    const cloneRootDir = path.join(tempRoot, 'clones-idempotent');

    const repo = await createRepo(dbHandle.db, {
      url: bareRepo,
      owner: 'local-fixture',
      name: 'fixture-repo',
      status: 'pending',
    });

    // 1. Cloning (run twice)
    await runCloningStage({
      db: dbHandle.db,
      repoId: repo.id,
      repoUrl: bareRepo,
      contentStoreDir,
      cloneRootDir,
      allowLocalPathForTests: true,
    });
    const filesAfter1 = await dbHandle.db.select().from(files).where(eq(files.repoId, repo.id));
    await runCloningStage({
      db: dbHandle.db,
      repoId: repo.id,
      repoUrl: bareRepo,
      contentStoreDir,
      cloneRootDir,
      allowLocalPathForTests: true,
    });
    const filesAfter2 = await dbHandle.db.select().from(files).where(eq(files.repoId, repo.id));
    expect(filesAfter2.map((f) => f.id).sort()).toEqual(filesAfter1.map((f) => f.id).sort());

    // 2. Parsing (run twice)
    await runParsingStage({ db: dbHandle.db, repoId: repo.id, contentStoreDir });
    const fileIds = filesAfter2.map((f) => f.id);
    const symbolsAfter1 = await dbHandle.db
      .select()
      .from(symbols)
      .where(inArray(symbols.fileId, fileIds));
    await runParsingStage({ db: dbHandle.db, repoId: repo.id, contentStoreDir });
    const symbolsAfter2 = await dbHandle.db
      .select()
      .from(symbols)
      .where(inArray(symbols.fileId, fileIds));
    expect(symbolsAfter2).toHaveLength(symbolsAfter1.length);

    // 3. Graphing (run twice)
    await runGraphingStage({ db: dbHandle.db, repoId: repo.id, contentStoreDir });
    const edges1 = await dbHandle.db.select().from(edges).where(eq(edges.repoId, repo.id));
    const mods1 = await dbHandle.db.select().from(modules).where(eq(modules.repoId, repo.id));
    await runGraphingStage({ db: dbHandle.db, repoId: repo.id, contentStoreDir });
    const edges2 = await dbHandle.db.select().from(edges).where(eq(edges.repoId, repo.id));
    const mods2 = await dbHandle.db.select().from(modules).where(eq(modules.repoId, repo.id));
    expect(edges2).toHaveLength(edges1.length);
    expect(mods2).toHaveLength(mods1.length);

    // 4. Indexing (run twice)
    const embedder = new FakeEmbedder(768);
    await runIndexingStage({
      db: dbHandle.db,
      repoId: repo.id,
      contentStoreDir,
      embedder,
      expectedEmbeddingDim: 768,
    });
    const chunks1 = await dbHandle.db.select().from(chunks).where(eq(chunks.repoId, repo.id));
    const reindex = await runIndexingStage({
      db: dbHandle.db,
      repoId: repo.id,
      contentStoreDir,
      embedder,
      expectedEmbeddingDim: 768,
    });
    const chunks2 = await dbHandle.db.select().from(chunks).where(eq(chunks.repoId, repo.id));
    expect(chunks2).toHaveLength(chunks1.length);
    expect(reindex.chunksInserted).toBe(0);
    expect(reindex.chunksEmbedded).toBe(0);

    // 5. Summarizing (run twice; second run makes 0 LLM calls)
    const llm = createScriptedSummaryLlm();
    const sum1 = await runSummarizingStage({
      db: dbHandle.db,
      repoId: repo.id,
      contentStoreDir,
      llm,
    });
    expect(sum1.llmCallsMade).toBeGreaterThan(0);
    const summaries1 = await dbHandle.db
      .select()
      .from(summaries)
      .where(eq(summaries.repoId, repo.id));

    const sum2 = await runSummarizingStage({
      db: dbHandle.db,
      repoId: repo.id,
      contentStoreDir,
      llm,
    });
    expect(sum2.llmCallsMade).toBe(0);
    const summaries2 = await dbHandle.db
      .select()
      .from(summaries)
      .where(eq(summaries.repoId, repo.id));
    expect(summaries2).toHaveLength(summaries1.length);
  }, 30_000);

  it('resumes from the interrupted stage after a worker crash between stages', async () => {
    const bareRepo = await createBareFixtureRepo(path.join(tempRoot, 'resume-repo'));
    const contentStoreDir = path.join(tempRoot, 'content-resume');
    const cloneRootDir = path.join(tempRoot, 'clones-resume');

    const repo = await createRepo(dbHandle.db, {
      url: bareRepo,
      owner: 'local-fixture',
      name: 'fixture-repo',
      status: 'pending',
    });
    const job = await createJob(dbHandle.db, { repoId: repo.id });

    // Run cloning and parsing, then simulate worker dying right as it enters graphing
    await transitionJob(dbHandle.db, job.id, 'cloning');
    await runCloningStage({
      db: dbHandle.db,
      repoId: repo.id,
      repoUrl: bareRepo,
      contentStoreDir,
      cloneRootDir,
      allowLocalPathForTests: true,
    });
    await transitionJob(dbHandle.db, job.id, 'parsing');
    await runParsingStage({ db: dbHandle.db, repoId: repo.id, contentStoreDir });
    await transitionJob(dbHandle.db, job.id, 'graphing');

    const baseHandlers = createPipelineStageHandlers({
      db: dbHandle.db,
      contentStoreDir,
      cloneRootDir,
      embedder: new FakeEmbedder(768),
      expectedEmbeddingDim: 768,
      llm: createScriptedSummaryLlm(),
      allowLocalPathForTests: true,
    });

    const resumedStages: ActiveExecutionStage[] = [];
    const trackedHandlers = {
      cloning: async (ctx: Parameters<typeof baseHandlers.cloning>[0]) => {
        resumedStages.push('cloning');
        await baseHandlers.cloning(ctx);
      },
      parsing: async (ctx: Parameters<typeof baseHandlers.parsing>[0]) => {
        resumedStages.push('parsing');
        await baseHandlers.parsing(ctx);
      },
      graphing: async (ctx: Parameters<typeof baseHandlers.graphing>[0]) => {
        resumedStages.push('graphing');
        await baseHandlers.graphing(ctx);
      },
      indexing: async (ctx: Parameters<typeof baseHandlers.indexing>[0]) => {
        resumedStages.push('indexing');
        await baseHandlers.indexing(ctx);
      },
      summarizing: async (ctx: Parameters<typeof baseHandlers.summarizing>[0]) => {
        resumedStages.push('summarizing');
        await baseHandlers.summarizing(ctx);
      },
      planning: async (ctx: Parameters<typeof baseHandlers.planning>[0]) => {
        resumedStages.push('planning');
        await baseHandlers.planning(ctx);
      },
      verifying: async (ctx: Parameters<typeof baseHandlers.verifying>[0]) => {
        resumedStages.push('verifying');
        await baseHandlers.verifying(ctx);
      },
    };

    const finalJob = await runJobPipeline(
      dbHandle.db,
      job.id,
      { jobId: job.id, repoId: repo.id, repoUrl: bareRepo },
      trackedHandlers,
    );

    expect(finalJob.status).toBe('done');
    // Cloning and parsing were NOT re-run; pipeline resumed at graphing
    expect(resumedStages).toEqual(['graphing', 'indexing', 'summarizing', 'planning', 'verifying']);

    const storedJob = await getJobById(dbHandle.db, job.id);
    expect(storedJob?.status).toBe('done');
  }, 30_000);
});
