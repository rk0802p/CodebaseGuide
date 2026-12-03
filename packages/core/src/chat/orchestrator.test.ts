import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chunkFile } from '../chunking/chunker.js';
import { embedRepoChunks } from '../chunking/embed-chunks.js';
import { persistChunks } from '../chunking/persist-chunks.js';
import { buildCitationVerificationCorpus } from '../citations/verifier.js';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, updateRepoPin, upsertFiles } from '../db/repositories.js';
import { FakeEmbedder, FakeLlm } from '../llm/fake.js';
import { populateChunkTsvectors } from '../retrieval/fts.js';
import {
  answerRepoQuestion,
  applyUnverifiedClaimPolicy,
  renderVerifiedChatAnswer,
  rewriteFollowUpQuery,
} from './orchestrator.js';

const PINNED_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

describe('Unverified-claim policy (Step 10.6)', () => {
  const corpus = buildCitationVerificationCorpus(PINNED_SHA, [
    { path: 'src/auth.ts', lineCount: 40, symbols: [] },
  ]);
  const retrievedBlocks = [
    { path: 'src/auth.ts', startLine: 1, endLine: 20, content: 'export function login() {}' },
  ];

  it('drops partially failed claims and indicates n claims removed', () => {
    const res = applyUnverifiedClaimPolicy(
      {
        summary: 'Auth overview',
        claims: [
          {
            type: 'code',
            text: 'login is implemented in auth.ts.',
            citations: [`src/auth.ts:1-10@${PINNED_SHA}`],
          },
          {
            type: 'code',
            text: 'hallucinated file claim.',
            citations: [`src/does-not-exist.ts:1-5@${PINNED_SHA}`],
          },
        ],
      },
      corpus,
      retrievedBlocks,
    );

    expect(res.fallbackUsed).toBe(false);
    expect(res.removedClaimsCount).toBe(1);
    expect(res.claims).toHaveLength(1);
    expect(renderVerifiedChatAnswer(res)).toContain('1 unverified claim removed.');
  });

  it('falls back to verified top retrieved locations when all code claims fail verification', () => {
    const res = applyUnverifiedClaimPolicy(
      {
        summary: 'Bad answer',
        claims: [
          {
            type: 'code',
            text: 'Claim 1 with out-of-range lines.',
            citations: [`src/auth.ts:500-600@${PINNED_SHA}`],
          },
          {
            type: 'code',
            text: 'Claim 2 with wrong SHA.',
            citations: ['src/auth.ts:1-5@1111111'],
          },
        ],
      },
      corpus,
      retrievedBlocks,
    );

    expect(res.fallbackUsed).toBe(true);
    expect(res.removedClaimsCount).toBe(2);
    expect(res.claims).toHaveLength(1);
    expect(res.claims[0]?.citations[0]?.path).toBe('src/auth.ts');
  });
});

describe('Chat orchestrator (Step 10.5)', () => {
  let dbHandle: DatabaseClient;
  let testDbUrl: string;

  beforeAll(() => {
    const config = loadConfig();
    if (!config.testDatabaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for chat orchestrator tests');
    }
    testDbUrl = config.testDatabaseUrl;
    dbHandle = createDb(testDbUrl);
  });

  beforeEach(async () => {
    await resetTestDatabase(testDbUrl);
  });

  afterAll(async () => {
    await dbHandle.close();
  });

  it('rewrites anaphoric follow-up questions with bounded history', () => {
    const rewritten = rewriteFollowUpQuery('How does it validate tokens?', [
      { role: 'user', content: 'Where is verifyJwtToken defined?' },
      { role: 'assistant', content: 'In src/auth.ts.' },
    ]);
    expect(rewritten).toContain('verifyJwtToken');
  });

  it('returns not found without calling LLM when zero chunks are retrieved', async () => {
    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/empty-chat',
      owner: 'example',
      name: 'empty-chat',
      status: 'indexed',
    });
    await updateRepoPin(dbHandle.db, repo.id, {
      indexedSha: PINNED_SHA,
      defaultBranch: 'main',
    });

    const llm = new FakeLlm();
    const result = await answerRepoQuestion(dbHandle.db, {
      repoId: repo.id,
      question: 'How does authentication work?',
      embedder: new FakeEmbedder(768),
      llm,
    });

    expect(result.llmCalled).toBe(false);
    expect(llm.callCount).toBe(0);
    expect(result.answer.notFound).toBe(true);
    expect(result.answer.summary).toContain('not found in the indexed code');
  });

  it('retrieves, calls LLM, keeps valid citations, and drops bad citations', async () => {
    const repo = await createRepo(dbHandle.db, {
      url: 'https://github.com/example/chat-ok',
      owner: 'example',
      name: 'chat-ok',
      status: 'indexed',
    });
    await updateRepoPin(dbHandle.db, repo.id, {
      indexedSha: PINNED_SHA,
      defaultBranch: 'main',
    });

    const source = [
      'export function verifyJwtToken(token: string): boolean {',
      '  return token.startsWith("jwt_");',
      '}',
    ].join('\n');

    const [fileRow] = await upsertFiles(dbHandle.db, repo.id, [
      {
        path: 'src/auth.ts',
        language: 'typescript',
        sizeBytes: Buffer.byteLength(source),
        lineCount: 3,
        contentHash: 'hash-auth-1',
        isTest: false,
        isGenerated: false,
      },
    ]);
    if (!fileRow) throw new Error('Expected fileRow');

    const generated = await chunkFile({
      filePath: 'src/auth.ts',
      language: 'typescript',
      source,
    });
    await persistChunks(dbHandle.db, {
      repoId: repo.id,
      files: [{ fileId: fileRow.id, chunks: generated }],
    });
    const embedder = new FakeEmbedder(768);
    await embedRepoChunks(dbHandle.db, { repoId: repo.id, embedder });
    await populateChunkTsvectors(dbHandle.db, { repoId: repo.id });

    const llm = new FakeLlm({
      scripted: [
        {
          kind: 'response',
          text: JSON.stringify({
            summary: 'verifyJwtToken checks the jwt_ prefix.',
            notFound: false,
            claims: [
              {
                type: 'code',
                text: 'verifyJwtToken validates tokens by checking the jwt_ prefix.',
                citations: [`src/auth.ts:1-3@${PINNED_SHA}`],
              },
              {
                type: 'code',
                text: 'Fake claim pointing to non-existent file.',
                citations: [`src/nonexistent.ts:1-10@${PINNED_SHA}`],
              },
            ],
          }),
        },
      ],
    });

    const result = await answerRepoQuestion(dbHandle.db, {
      repoId: repo.id,
      question: 'How does verifyJwtToken work?',
      embedder,
      llm,
    });

    expect(result.llmCalled).toBe(true);
    expect(result.answer.claims).toHaveLength(1);
    expect(result.answer.removedClaimsCount).toBe(1);
    expect(result.answer.claims[0]?.citations[0]?.path).toBe('src/auth.ts');
  });
});
