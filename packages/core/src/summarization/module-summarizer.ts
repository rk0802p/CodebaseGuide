import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { modules, summaries } from '../db/schema.js';
import { InvalidLlmOutputError, chatJson } from '../llm/json.js';
import type { LlmClient } from '../llm/types.js';
import { renderSummaryPrompt } from './prompts.js';
import { type ModuleSummary, ModuleSummarySchema } from './schemas.js';
import type { SummaryBudgetGuard } from './symbol-summarizer.js';

export interface ModuleMemberFileInput {
  fileId: string;
  path: string;
  centrality: number;
  summaryText: string;
  summaryHash: string;
}

export interface SummarizeModuleInput {
  repoId: string;
  moduleId: string;
  directoryHint: string;
  memberFiles: readonly ModuleMemberFileInput[];
}

export interface SummarizeModuleOptions {
  input: SummarizeModuleInput;
  llm: LlmClient;
  /** Mutable set of lowercased module names already claimed in this repo. */
  usedNames?: Set<string>;
  budgetGuard?: SummaryBudgetGuard;
  promptsDir?: string;
}

export interface SummarizeModuleResult {
  summary: ModuleSummary;
  cacheHit: boolean;
  degraded: boolean;
  inputHash: string;
  promptVersion: string;
}

/**
 * Normalizes a module name to at most 3 words and appends a deterministic
 * collision suffix (` 2` or `-2`) if `usedNames` already contains it.
 */
export function ensureUniqueModuleName(rawName: string, usedNames: Set<string>): string {
  const words = rawName.trim().split(/\s+/).filter(Boolean).slice(0, 3);
  const base = words.length > 0 ? words.join(' ') : 'Module';

  if (!usedNames.has(base.toLowerCase())) {
    usedNames.add(base.toLowerCase());
    return base;
  }

  let suffix = 2;
  while (true) {
    const candidate =
      words.length < 3 ? `${base} ${suffix}` : `${words[0]} ${words[1]} ${words[2]}-${suffix}`;
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
    suffix++;
  }
}

/**
 * Computes a Merkle-style input hash for a module summary from its member files'
 * paths, centralities, and file summary hashes.
 */
export function computeModuleSummaryInputHash(input: SummarizeModuleInput): string {
  const payload = JSON.stringify({
    directoryHint: input.directoryHint,
    memberFiles: [...input.memberFiles]
      .map((f) => ({
        path: f.path,
        centrality: f.centrality,
        summaryHash: f.summaryHash,
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * Summarizes and names a module (≤ 3 words, unique within repo) from its member file
 * summaries and top-centrality files, caching in `summaries` and updating `modules`.
 */
export async function summarizeModule(
  db: DatabaseClient['db'],
  options: SummarizeModuleOptions,
): Promise<SummarizeModuleResult> {
  const { input } = options;
  const usedNames = options.usedNames ?? new Set<string>();
  const inputHash = computeModuleSummaryInputHash(input);

  const sortedByCentrality = [...input.memberFiles].sort(
    (a, b) => b.centrality - a.centrality || a.path.localeCompare(b.path),
  );
  const topFiles = sortedByCentrality
    .slice(0, 5)
    .map((f) => `${f.path} (centrality ${f.centrality.toFixed(3)})`)
    .join(', ');
  const fileSummariesText = sortedByCentrality
    .map((f) => `- ${f.path}: ${f.summaryText}`)
    .join('\n');

  const prompt = await renderSummaryPrompt(
    'module',
    {
      directoryHint: input.directoryHint,
      topFiles: topFiles || 'none',
      fileSummaries: fileSummariesText || 'none',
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
        eq(summaries.targetType, 'module'),
        eq(summaries.targetId, input.moduleId),
        eq(summaries.promptVersion, prompt.promptVersion),
      ),
    )
    .limit(1);

  const cachedRow = existing[0];
  if (cachedRow && cachedRow.inputHash === inputHash) {
    const parsed = ModuleSummarySchema.safeParse(cachedRow.content);
    if (parsed.success) {
      usedNames.add(parsed.data.name.toLowerCase());
      return {
        summary: parsed.data,
        cacheHit: true,
        degraded: false,
        inputHash,
        promptVersion: prompt.promptVersion,
      };
    }
  }

  const estimatedTokens = Math.ceil(prompt.rendered.length / 4) + 320;
  if (options.budgetGuard && !options.budgetGuard.canSpend(estimatedTokens)) {
    const fallbackName = ensureUniqueModuleName(input.directoryHint || 'Module', usedNames);
    const fallback: ModuleSummary = {
      name: fallbackName,
      summary: `Module covering ${input.memberFiles.map((f) => f.path).join(', ')}.`,
      responsibilities: [`Implements ${input.directoryHint || 'core'} functionality`],
      mentions: input.memberFiles.map((f) => f.path),
    };
    return {
      summary: fallback,
      cacheHit: false,
      degraded: true,
      inputHash,
      promptVersion: prompt.promptVersion,
    };
  }

  let parsedSummary: ModuleSummary;
  let provider = 'unknown';
  let model = 'unknown';
  try {
    const chatResult = await chatJson(options.llm, ModuleSummarySchema, {
      system:
        'You are a codebase documentation assistant. Return only valid JSON matching the requested schema.',
      messages: [{ role: 'user', content: prompt.rendered }],
      maxTokens: 512,
      temperature: 0,
    });

    const reportedTokens =
      chatResult.response.usage.inputTokens + chatResult.response.usage.outputTokens;
    options.budgetGuard?.recordUsage(reportedTokens > 0 ? reportedTokens : estimatedTokens);
    parsedSummary = chatResult.data;
    provider = chatResult.response.provider;
    model = chatResult.response.model;
  } catch (err) {
    if (!(err instanceof InvalidLlmOutputError)) {
      throw err;
    }
    const fallbackName = ensureUniqueModuleName(input.directoryHint || 'Core Module', usedNames);
    const fallback: ModuleSummary = {
      name: fallbackName,
      summary: `Module covering ${input.directoryHint || 'core'} (${input.memberFiles.length} files).`,
      responsibilities: [`Implements ${input.directoryHint || 'core'} functionality`],
      mentions: input.memberFiles.map((f) => f.path),
    };
    return {
      summary: fallback,
      cacheHit: false,
      degraded: true,
      inputHash,
      promptVersion: prompt.promptVersion,
    };
  }

  const uniqueName = ensureUniqueModuleName(parsedSummary.name, usedNames);
  const finalSummary: ModuleSummary = {
    ...parsedSummary,
    name: uniqueName,
  };

  const [upsertedSummary] = await db
    .insert(summaries)
    .values({
      repoId: input.repoId,
      targetType: 'module',
      targetId: input.moduleId,
      promptVersion: prompt.promptVersion,
      inputHash,
      modelClass: 'reasoning',
      provider,
      model,
      content: finalSummary,
    })
    .onConflictDoUpdate({
      target: [summaries.targetType, summaries.targetId, summaries.promptVersion],
      set: {
        inputHash,
        modelClass: 'reasoning',
        provider,
        model,
        content: finalSummary,
        createdAt: new Date(),
      },
    })
    .returning({ id: summaries.id });

  await db
    .update(modules)
    .set({
      name: finalSummary.name,
      ...(upsertedSummary ? { summaryId: upsertedSummary.id } : {}),
    })
    .where(and(eq(modules.id, input.moduleId), eq(modules.repoId, input.repoId)));

  return {
    summary: finalSummary,
    cacheHit: false,
    degraded: false,
    inputHash,
    promptVersion: prompt.promptVersion,
  };
}
