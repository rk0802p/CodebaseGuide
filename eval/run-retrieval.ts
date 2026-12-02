import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EvalBaselineSchema,
  EvalDatasetSchema,
  FakeEmbedder,
  checkEvalRegression,
  chunkFile,
  createDb,
  createRepo,
  detectLanguage,
  embedRepoChunks,
  evaluateRetrieval,
  formatEvalTable,
  loadConfig,
  persistChunks,
  populateChunkTsvectors,
  resetTestDatabase,
  searchChunksHybrid,
  upsertFiles,
  walkRepoFiles,
} from '../packages/core/src/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const EVAL_REPO_DIR = path.join(THIS_DIR, 'repos', 'shop-api');
const GOLDEN_PATH = path.join(THIS_DIR, 'golden', 'shop-api.json');
const BASELINE_PATH = path.join(THIS_DIR, 'baseline.json');

async function indexEvalRepo(
  db: ReturnType<typeof createDb>['db'],
  embeddingDim: number,
): Promise<{ repoId: string; embedder: FakeEmbedder }> {
  const repo = await createRepo(db, {
    url: 'https://github.com/codetour-eval/shop-api',
    owner: 'codetour-eval',
    name: 'shop-api',
    status: 'ready',
  });

  const walk = await walkRepoFiles(EVAL_REPO_DIR);
  const filePayloads = await Promise.all(
    walk.files.map(async (f) => {
      const fullPath = path.join(EVAL_REPO_DIR, f.relativePath);
      const source = await fs.readFile(fullPath, 'utf8');
      const language = detectLanguage(f.relativePath);
      return {
        relativePath: f.relativePath,
        source,
        language,
        sizeBytes: f.sizeBytes,
        lineCount: source.split(/\r?\n/).length,
        contentHash: crypto.createHash('sha256').update(source).digest('hex'),
        isTest: f.relativePath.startsWith('tests/'),
      };
    }),
  );

  const persistedFiles = await upsertFiles(
    db,
    repo.id,
    filePayloads.map((f) => ({
      path: f.relativePath,
      language: f.language,
      sizeBytes: f.sizeBytes,
      lineCount: f.lineCount,
      contentHash: f.contentHash,
      isTest: f.isTest,
      isGenerated: false,
    })),
  );

  const fileIdByPath = new Map(persistedFiles.map((f) => [f.path, f.id]));
  const fileChunksInputs = [];

  for (const file of filePayloads) {
    const fileId = fileIdByPath.get(file.relativePath);
    if (!fileId) {
      continue;
    }
    const chunks = await chunkFile({
      filePath: file.relativePath,
      source: file.source,
      language: file.language,
    });
    fileChunksInputs.push({ fileId, chunks });
  }

  await persistChunks(db, { repoId: repo.id, files: fileChunksInputs });
  await populateChunkTsvectors(db, { repoId: repo.id });

  const embedder = new FakeEmbedder(embeddingDim);
  await embedRepoChunks(db, {
    repoId: repo.id,
    embedder,
    expectedDimension: embeddingDim,
  });

  return { repoId: repo.id, embedder };
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const writeBaseline = args.has('--write-baseline');
  const enforceBar = args.has('--enforce-bar');

  const config = loadConfig(process.env);
  if (!config.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required to run eval:retrieval');
  }

  await resetTestDatabase(config.testDatabaseUrl);
  const dbClient = createDb(config.testDatabaseUrl);

  try {
    const { repoId, embedder } = await indexEvalRepo(dbClient.db, config.expectedEmbeddingDim);
    const datasetRaw = JSON.parse(await fs.readFile(GOLDEN_PATH, 'utf8'));
    const dataset = EvalDatasetSchema.parse(datasetRaw);

    const report = await evaluateRetrieval({
      dataset: dataset.dataset,
      questions: dataset.questions,
      retriever: async (query, topK) => {
        const hits = await searchChunksHybrid(dbClient.db, {
          repoId,
          query,
          embedder,
          limit: topK,
        });
        return hits.map((h) => ({
          filePath: h.filePath,
          text: h.text,
        }));
      },
    });

    console.log('\nRetrieval Evaluation Results');
    console.log(formatEvalTable([report]));
    console.log('');

    if (writeBaseline) {
      const baseline = {
        dataset: report.dataset,
        recordedAt: new Date().toISOString(),
        metrics: report.metrics,
      };
      await fs.writeFile(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
      console.log(`Baseline written to ${path.relative(REPO_ROOT, BASELINE_PATH)}`);
    } else {
      try {
        const baselineRaw = JSON.parse(await fs.readFile(BASELINE_PATH, 'utf8'));
        const baseline = EvalBaselineSchema.parse(baselineRaw);
        const regression = checkEvalRegression(report.metrics, baseline.metrics, 0.03);
        if (!regression.passed) {
          console.error(`Retrieval regression check FAILED:\n- ${regression.reasons.join('\n- ')}`);
          process.exitCode = 1;
        } else {
          console.log('Baseline regression check: PASSED (within 0.03 tolerance).');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
    }

    if (enforceBar && report.metrics.recallAt10 < 0.7) {
      console.error(
        `Retrieval quality bar FAILED: recall@10 = ${report.metrics.recallAt10} < 0.70`,
      );
      process.exitCode = 1;
    }
  } finally {
    await dbClient.close();
  }
}

void main();
