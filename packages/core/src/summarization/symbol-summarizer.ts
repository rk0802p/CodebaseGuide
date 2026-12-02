import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { summaries } from '../db/schema.js';
import { chatJson } from '../llm/json.js';
import type { LlmClient } from '../llm/types.js';
import { renderSummaryPrompt } from './prompts.js';
import { type SymbolSummary, SymbolSummarySchema } from './schemas.js';

export interface SummaryBudgetGuard {
  canSpend(estimatedTokens?: number): boolean;
  recordUsage(tokensUsed: number): void;
}

export interface SummarizeSymbolInput {
  repoId: string;
  symbolId: string;
  filePath: string;
  qualifiedName: string;
  kind: string;
  signature: string;
  source: string;
  neighbors?: readonly string[];
}

export interface SummarizeSymbolOptions {
  input: SummarizeSymbolInput;
  llm: LlmClient;
  model?: string;
  budgetGuard?: SummaryBudgetGuard;
  promptsDir?: string;
}

export interface SummarizeSymbolResult {
  summary: SymbolSummary;
  cacheHit: boolean;
  degraded: boolean;
  inputHash: string;
  promptVersion: string;
}

/**
 * Computes a deterministic SHA-256 input hash for a symbol summary request.
 */
export function computeSymbolSummaryInputHash(input: SummarizeSymbolInput): string {
  const payload = JSON.stringify({
    filePath: input.filePath,
    qualifiedName: input.qualifiedName,
    kind: input.kind,
    signature: input.signature,
    neighbors: [...(input.neighbors ?? [])].sort(),
    source: input.source,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * Summarizes a single symbol lazily on demand, caching the validated JSON summary
 * in Postgres `summaries` keyed by `(target_type='symbol', target_id, prompt_version)`
 * and invalidating whenever `input_hash` changes. Consults `budgetGuard` before calling
 * the LLM and degrades gracefully to a template summary when budget is exhausted.
 */
export async function summarizeSymbol(
  db: DatabaseClient['db'],
  options: SummarizeSymbolOptions,
): Promise<SummarizeSymbolResult> {
  const { input } = options;
  const inputHash = computeSymbolSummaryInputHash(input);
  const neighborsText =
    input.neighbors && input.neighbors.length > 0 ? [...input.neighbors].sort().join(', ') : 'none';

  const prompt = await renderSummaryPrompt(
    'symbol',
    {
      filePath: input.filePath,
      qualifiedName: input.qualifiedName,
      kind: input.kind,
      signature: input.signature,
      neighbors: neighborsText,
      source: input.source,
    },
    options.promptsDir,
  );

  const existing = await db
    .select({
      inputHash: summaries.inputHash,
      content: summaries.content,
    })
    .from(summaries)
    .where(
      and(
        eq(summaries.targetType, 'symbol'),
        eq(summaries.targetId, input.symbolId),
        eq(summaries.promptVersion, prompt.promptVersion),
      ),
    )
    .limit(1);

  const cachedRow = existing[0];
  if (cachedRow && cachedRow.inputHash === inputHash) {
    const parsed = SymbolSummarySchema.safeParse(cachedRow.content);
    if (parsed.success) {
      return {
        summary: parsed.data,
        cacheHit: true,
        degraded: false,
        inputHash,
        promptVersion: prompt.promptVersion,
      };
    }
  }

  const estimatedTokens = Math.ceil(prompt.rendered.length / 4) + 256;
  if (options.budgetGuard && !options.budgetGuard.canSpend(estimatedTokens)) {
    return {
      summary: {
        summary: `${input.kind} ${input.qualifiedName} in ${input.filePath}: ${input.signature}`,
        inputs: [],
        sideEffects: [],
        mentions: [input.qualifiedName, input.filePath],
      },
      cacheHit: false,
      degraded: true,
      inputHash,
      promptVersion: prompt.promptVersion,
    };
  }

  const chatResult = await chatJson(options.llm, SymbolSummarySchema, {
    system:
      'You are a codebase documentation assistant. Return only valid JSON matching the requested schema.',
    messages: [{ role: 'user', content: prompt.rendered }],
    maxTokens: 512,
    temperature: 0,
  });

  const reportedTokens =
    chatResult.response.usage.inputTokens + chatResult.response.usage.outputTokens;
  const usedTokens = reportedTokens > 0 ? reportedTokens : estimatedTokens;
  options.budgetGuard?.recordUsage(usedTokens);

  await db
    .insert(summaries)
    .values({
      repoId: input.repoId,
      targetType: 'symbol',
      targetId: input.symbolId,
      promptVersion: prompt.promptVersion,
      inputHash,
      modelClass: 'fast',
      provider: chatResult.response.provider,
      model: chatResult.response.model,
      content: chatResult.data,
    })
    .onConflictDoUpdate({
      target: [summaries.targetType, summaries.targetId, summaries.promptVersion],
      set: {
        inputHash,
        modelClass: 'fast',
        provider: chatResult.response.provider,
        model: chatResult.response.model,
        content: chatResult.data,
        createdAt: new Date(),
      },
    });

  return {
    summary: chatResult.data,
    cacheHit: false,
    degraded: false,
    inputHash,
    promptVersion: prompt.promptVersion,
  };
}
