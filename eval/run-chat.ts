import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ChatEvalDatasetSchema,
  DEFAULT_PROVIDER_ENTRIES,
  FakeEmbedder,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
  OpenAiCompatClient,
  PooledLlmRouter,
  ProviderRateLimiter,
  RetryingLlmClient,
  answerRepoQuestion,
  buildCitationVerificationCorpus,
  chunkFile,
  createDb,
  createRepo,
  detectLanguage,
  embedRepoChunks,
  evaluateChat,
  formatChatEvalTable,
  loadConfig,
  persistChunks,
  populateChunkTsvectors,
  resetTestDatabase,
  updateRepoPin,
  upsertFiles,
  walkRepoFiles,
} from '../packages/core/src/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_REPO_DIR = path.join(THIS_DIR, 'repos', 'shop-api');
const GOLDEN_PATH = path.join(THIS_DIR, 'golden', 'shop-api-chat.json');
const BASELINE_PATH = path.join(THIS_DIR, 'chat-baseline.json');
const PINNED_SHA = 'deadbeef1234567890abcdef1234567890abcdef';

function createOfflineGroundedLlm(): LlmClient {
  return {
    chat: async (req: LlmChatRequest): Promise<LlmChatResponse> => {
      const prompt = req.messages.map((m) => m.content).join('\n');
      const match = prompt.match(/\[1\]\s+([^\s:]+):(\d+)-(\d+)@([0-9a-f]+)/i);
      if (!match) {
        return {
          text: JSON.stringify({
            summary: 'not found in the indexed code',
            notFound: true,
            claims: [],
          }),
          provider: 'fake-chat',
          model: 'offline-v1',
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      }
      const [, filePath, startLine, endLine, sha] = match;
      return {
        text: JSON.stringify({
          summary: `Relevant implementation is located in ${filePath}.`,
          notFound: false,
          claims: [
            {
              type: 'code',
              text: `See ${filePath} lines ${startLine}-${endLine}.`,
              citations: [`${filePath}:${startLine}-${endLine}@${sha}`],
            },
          ],
        }),
        provider: 'fake-chat',
        model: 'offline-v1',
        usage: { inputTokens: 200, outputTokens: 40 },
      };
    },
  };
}

function createLiveLlmRouter(): LlmClient {
  const ordered = [...DEFAULT_PROVIDER_ENTRIES].sort((a, b) =>
    a.name === 'gemini' ? -1 : b.name === 'gemini' ? 1 : 0,
  );
  const targets = [];
  for (const entry of ordered) {
    if (entry.privacy === 'local') continue;
    const key = entry.keyEnvVar ? process.env[entry.keyEnvVar]?.trim() : undefined;
    if (!key) continue;
    if (entry.name !== 'gemini' && entry.name !== 'groq') continue;
    const model = entry.name === 'gemini' ? 'gemini-flash-lite-latest' : entry.model;
    const raw = new OpenAiCompatClient({
      provider: entry.name,
      baseURL: entry.baseURL,
      apiKey: key,
      model,
      timeoutMs: 25_000,
      supportsJsonMode: entry.jsonMode,
    });
    targets.push({
      entry: entry.name === 'gemini' ? { ...entry, rpm: 12 } : entry,
      client: new RetryingLlmClient(raw, { maxAttempts: 4, baseDelayMs: 2000 }),
      rateLimiter: new ProviderRateLimiter(entry.name, {
        rpm: entry.name === 'gemini' ? 12 : entry.rpm,
        rpd: entry.rpd ?? undefined,
        tpd: entry.tpd ?? undefined,
      }),
    });
  }
  if (targets.length === 0) {
    throw new Error('No live LLM API keys configured for --live chat eval');
  }
  return new PooledLlmRouter({ targets });
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const liveMode = args.has('--live');
  const enforceBar = args.has('--enforce-bar');
  const updateBaseline = args.has('--update-baseline');

  const config = loadConfig();
  const dbUrl = config.testDatabaseUrl ?? config.databaseUrl;
  await resetTestDatabase(dbUrl);
  const dbClient = createDb(dbUrl);

  try {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/codetour-eval/shop-api',
      owner: 'codetour-eval',
      name: 'shop-api',
      status: 'indexed',
    });
    await updateRepoPin(dbClient.db, repo.id, {
      indexedSha: PINNED_SHA,
      defaultBranch: 'main',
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
          sizeBytes: Buffer.byteLength(source),
          lineCount: source.split(/\r?\n/).length,
          contentHash: crypto.createHash('sha256').update(source).digest('hex'),
        };
      }),
    );

    const insertedFiles = await upsertFiles(
      dbClient.db,
      repo.id,
      filePayloads.map((f) => ({
        path: f.relativePath,
        language: f.language,
        sizeBytes: f.sizeBytes,
        lineCount: f.lineCount,
        contentHash: f.contentHash,
        isTest: f.relativePath.includes('.test.'),
        isGenerated: false,
      })),
    );
    const fileByPath = new Map(insertedFiles.map((row) => [row.path, row]));

    const fileChunksInputs = [];
    for (const f of filePayloads) {
      const row = fileByPath.get(f.relativePath);
      if (!row) continue;
      const generated = await chunkFile({
        filePath: f.relativePath,
        language: f.language,
        source: f.source,
      });
      fileChunksInputs.push({ fileId: row.id, chunks: generated });
    }

    await persistChunks(dbClient.db, { repoId: repo.id, files: fileChunksInputs });
    const embedder = new FakeEmbedder(config.expectedEmbeddingDim);
    await embedRepoChunks(dbClient.db, { repoId: repo.id, embedder });
    await populateChunkTsvectors(dbClient.db, { repoId: repo.id });

    const corpus = buildCitationVerificationCorpus(
      PINNED_SHA,
      insertedFiles.map((f) => ({ path: f.path, lineCount: f.lineCount, symbols: [] })),
    );

    const rawDataset = JSON.parse(await fs.readFile(GOLDEN_PATH, 'utf8'));
    const dataset = ChatEvalDatasetSchema.parse(rawDataset);
    const llm = liveMode ? createLiveLlmRouter() : createOfflineGroundedLlm();

    let idx = 0;
    const report = await evaluateChat(dataset, corpus, async (question) => {
      idx += 1;
      process.stderr.write(`[chat-eval ${idx}/${dataset.questions.length}]\n`);
      const res = await answerRepoQuestion(dbClient.db, {
        repoId: repo.id,
        question,
        embedder,
        llm,
      });
      return res.answer;
    });

    process.stdout.write(`${formatChatEvalTable(report)}\n`);

    if (updateBaseline) {
      await fs.writeFile(
        BASELINE_PATH,
        `${JSON.stringify({ mode: liveMode ? 'live' : 'offline', ...report.metrics }, null, 2)}\n`,
      );
    }

    if (enforceBar) {
      if (report.metrics.citationValidityRate < 0.95 || report.metrics.hallucinatedFileRate > 0) {
        process.stderr.write('Chat eval bar failed\n');
        process.exit(1);
      }
    }
  } finally {
    await dbClient.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
