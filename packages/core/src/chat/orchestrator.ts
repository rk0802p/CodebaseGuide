import { eq, inArray } from 'drizzle-orm';
import { parseCitation } from '../citations/citation.js';
import {
  type CitationVerificationCorpus,
  buildCitationVerificationCorpus,
  verifyCitation,
} from '../citations/verifier.js';
import type { AppDatabase } from '../db/client.js';
import { getFilesByRepo } from '../db/repositories.js';
import { repos, symbols as symbolsTable } from '../db/schema.js';
import type { Citation, Claim } from '../domain/schemas.js';
import { AppError } from '../errors.js';
import type { Embedder } from '../llm/embedder.js';
import { chatJson } from '../llm/json.js';
import type { LlmClient } from '../llm/types.js';
import { expandHitsWithGraph } from '../retrieval/graph-expansion.js';
import { searchChunksHybrid } from '../retrieval/hybrid-rrf.js';
import { type ChatContextBlock, type ChatHistoryTurn, renderChatPrompt } from './prompts.js';
import {
  type RawLlmChatAnswer,
  RawLlmChatAnswerSchema,
  type VerifiedChatAnswer,
  renderChatAnswer,
} from './schemas.js';

export const DEFAULT_CHAT_CONTEXT_TOKEN_BUDGET = 4000;
export const DEFAULT_CHAT_TOP_K = 8;

const FOLLOW_UP_CUE_RE = /\b(it|that|this|they|them|those|these|its|their|there|above)\b/i;

/**
 * Rewrites short or anaphoric follow-up questions by appending bounded keywords
 * from recent user turns so hybrid retrieval resolves references accurately.
 */
export function rewriteFollowUpQuery(
  question: string,
  history?: readonly ChatHistoryTurn[],
  maxHistoryTurns = 4,
): string {
  const trimmed = question.trim();
  if (!history || history.length === 0) {
    return trimmed;
  }

  const wordCount = trimmed.split(/\s+/).length;
  const needsContext = wordCount <= 6 || FOLLOW_UP_CUE_RE.test(trimmed);
  if (!needsContext) {
    return trimmed;
  }

  const recentUserTurns = history
    .slice(-maxHistoryTurns)
    .filter((t) => t.role === 'user')
    .slice(-2)
    .map((t) => t.content.trim())
    .filter((t) => t.length > 0 && t !== trimmed);

  if (recentUserTurns.length === 0) {
    return trimmed;
  }

  const combined = `${trimmed} (context: ${recentUserTurns.join(' ; ')})`;
  return combined.length > 320 ? combined.slice(0, 320) : combined;
}

/**
 * Applies the Step 10.6 unverified-claim policy:
 * - Drops any code claim whose citations all fail parsing or deterministic verification.
 * - Keeps conceptual claims explicitly marked `type: 'general'`.
 * - If all code claims fail verification, falls back to verified top retrieved locations.
 * - Guarantees the returned answer NEVER contains an unverified code citation.
 */
export function applyUnverifiedClaimPolicy(
  rawAnswer: RawLlmChatAnswer,
  corpus: CitationVerificationCorpus,
  retrievedBlocks: readonly ChatContextBlock[],
): VerifiedChatAnswer {
  const keptClaims: Claim[] = [];
  let removedClaimsCount = 0;

  for (const rawClaim of rawAnswer.claims) {
    if (rawClaim.type === 'general') {
      keptClaims.push({
        type: 'general',
        text: rawClaim.text,
        citations: [],
      });
      continue;
    }

    const verifiedCitations: Citation[] = [];
    for (const rawCite of rawClaim.citations) {
      let parsed: Citation;
      try {
        parsed =
          typeof rawCite === 'string'
            ? parseCitation(rawCite, { defaultSha: corpus.pinnedSha })
            : rawCite;
      } catch {
        continue;
      }
      const check = verifyCitation(parsed, corpus);
      if (check.valid) {
        verifiedCitations.push(check.citation);
      }
    }

    if (verifiedCitations.length > 0) {
      keptClaims.push({
        type: 'code',
        text: rawClaim.text,
        citations: verifiedCitations,
      });
    } else {
      removedClaimsCount += 1;
    }
  }

  const hasVerifiedCodeClaim = keptClaims.some((c) => c.type === 'code');

  if (!hasVerifiedCodeClaim && removedClaimsCount > 0) {
    const fallbackClaims: Claim[] = [];
    for (const block of retrievedBlocks.slice(0, 3)) {
      const candidate: Citation = {
        path: block.path,
        startLine: block.startLine,
        endLine: block.endLine,
        sha: corpus.pinnedSha,
        ...(block.symbolName ? { symbolName: block.symbolName } : {}),
      };
      const check = verifyCitation(candidate, corpus);
      if (check.valid) {
        fallbackClaims.push({
          type: 'code',
          text: `Relevant code in ${block.path} (lines ${block.startLine}-${block.endLine}).`,
          citations: [check.citation],
        });
      }
    }

    if (fallbackClaims.length > 0) {
      return {
        summary: `Could not verify model claims (${removedClaimsCount} removed). Top retrieved locations:`,
        claims: fallbackClaims,
        notFound: false,
        removedClaimsCount,
        fallbackUsed: true,
      };
    }

    return {
      summary: 'not found in the indexed code',
      claims: [],
      notFound: true,
      removedClaimsCount,
      fallbackUsed: true,
    };
  }

  if (keptClaims.length === 0) {
    return {
      summary: rawAnswer.summary ?? 'not found in the indexed code',
      claims: [],
      notFound: rawAnswer.notFound ?? true,
      removedClaimsCount,
      fallbackUsed: false,
    };
  }

  return {
    ...(rawAnswer.summary !== undefined ? { summary: rawAnswer.summary } : {}),
    claims: keptClaims,
    notFound: rawAnswer.notFound ?? false,
    removedClaimsCount,
    fallbackUsed: false,
  };
}

/**
 * Renders a `VerifiedChatAnswer` to markdown, appending a subtle removal notice
 * when unverified claims were dropped.
 */
export function renderVerifiedChatAnswer(answer: VerifiedChatAnswer): string {
  const base = renderChatAnswer(answer);
  if (answer.removedClaimsCount > 0 && !answer.fallbackUsed) {
    const suffix = `_${answer.removedClaimsCount} unverified claim${answer.removedClaimsCount === 1 ? '' : 's'} removed._`;
    return base.length > 0 ? `${base}\n\n${suffix}` : suffix;
  }
  return base;
}

export interface AnswerRepoQuestionOptions {
  repoId: string;
  question: string;
  embedder: Embedder;
  llm: LlmClient;
  history?: readonly ChatHistoryTurn[];
  topK?: number;
  contextTokenBudget?: number;
  promptsDir?: string;
}

export interface AnswerRepoQuestionResult {
  answer: VerifiedChatAnswer;
  effectiveQuery: string;
  retrievalCount: number;
  llmCalled: boolean;
  retrievedBlocks: ChatContextBlock[];
}

/**
 * Orchestrates grounded codebase Q&A:
 * follow-up rewrite -> hybrid retrieval -> graph expansion -> token-budgeted prompt
 * -> `chatJson` -> pure deterministic citation verification & fallback policy.
 */
export async function answerRepoQuestion(
  db: AppDatabase,
  options: AnswerRepoQuestionOptions,
): Promise<AnswerRepoQuestionResult> {
  const [repoRow] = await db.select().from(repos).where(eq(repos.id, options.repoId)).limit(1);
  if (!repoRow) {
    throw new AppError('NOT_FOUND', `Repository not found: ${options.repoId}`);
  }

  const pinnedSha = repoRow.indexedSha ?? '0000000';
  const effectiveQuery = rewriteFollowUpQuery(options.question, options.history);

  const hybridHits = await searchChunksHybrid(db, {
    repoId: options.repoId,
    query: effectiveQuery,
    embedder: options.embedder,
    limit: options.topK ?? DEFAULT_CHAT_TOP_K,
  });

  if (hybridHits.length === 0) {
    return {
      answer: {
        summary: 'not found in the indexed code',
        claims: [],
        notFound: true,
        removedClaimsCount: 0,
        fallbackUsed: false,
      },
      effectiveQuery,
      retrievalCount: 0,
      llmCalled: false,
      retrievedBlocks: [],
    };
  }

  const expanded = await expandHitsWithGraph(db, {
    repoId: options.repoId,
    seeds: hybridHits,
    tokenBudget: options.contextTokenBudget ?? DEFAULT_CHAT_CONTEXT_TOKEN_BUDGET,
  });

  const contextBlocks: ChatContextBlock[] = [];
  const seen = new Set<string>();
  const tokenBudget = options.contextTokenBudget ?? DEFAULT_CHAT_CONTEXT_TOKEN_BUDGET;
  let usedTokens = 0;

  for (const hit of expanded.chunks) {
    const key = `${hit.filePath}:${hit.startLine}-${hit.endLine}`;
    if (seen.has(key)) continue;
    const est = Math.ceil(hit.text.length / 4);
    if (usedTokens + est > tokenBudget && contextBlocks.length > 0) break;
    seen.add(key);
    usedTokens += est;
    contextBlocks.push({
      path: hit.filePath,
      startLine: hit.startLine,
      endLine: hit.endLine,
      content: hit.text,
    });
  }

  const repoFiles = await getFilesByRepo(db, options.repoId);
  const fileIds = repoFiles.map((f) => f.id);
  const symbolRows =
    fileIds.length > 0
      ? await db.select().from(symbolsTable).where(inArray(symbolsTable.fileId, fileIds))
      : [];
  const symbolsByFileId = new Map<string, typeof symbolRows>();
  for (const sym of symbolRows) {
    const list = symbolsByFileId.get(sym.fileId) ?? [];
    list.push(sym);
    symbolsByFileId.set(sym.fileId, list);
  }

  const corpus = buildCitationVerificationCorpus(
    pinnedSha,
    repoFiles.map((f) => ({
      path: f.path,
      lineCount: f.lineCount,
      symbols: (symbolsByFileId.get(f.id) ?? []).map((s) => ({
        name: s.name,
        qualifiedName: s.qualifiedName,
        startLine: s.startLine,
        endLine: s.endLine,
      })),
    })),
  );

  const rendered = await renderChatPrompt({
    question: options.question,
    pinnedSha,
    contextBlocks,
    ...(options.history ? { history: options.history } : {}),
    ...(options.promptsDir !== undefined ? { promptsDir: options.promptsDir } : {}),
  });

  const { data: rawAnswer } = await chatJson(llmCallWrapper(options.llm), RawLlmChatAnswerSchema, {
    system: rendered.system,
    messages: [{ role: 'user', content: rendered.user }],
    maxTokens: 1500,
    temperature: 0,
  });

  const verifiedAnswer = applyUnverifiedClaimPolicy(rawAnswer, corpus, contextBlocks);

  return {
    answer: verifiedAnswer,
    effectiveQuery,
    retrievalCount: contextBlocks.length,
    llmCalled: true,
    retrievedBlocks: contextBlocks,
  };
}

function llmCallWrapper(llm: LlmClient): LlmClient {
  return llm;
}
