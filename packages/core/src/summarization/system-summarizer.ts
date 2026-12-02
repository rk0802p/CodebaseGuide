import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { summaries } from '../db/schema.js';
import { chatJson } from '../llm/json.js';
import type { LlmClient } from '../llm/types.js';
import { renderSummaryPrompt } from './prompts.js';
import { type SystemOverview, SystemOverviewSchema } from './schemas.js';
import type { SummaryBudgetGuard } from './symbol-summarizer.js';

export interface SystemModuleSummaryInput {
  moduleId: string;
  name: string;
  summaryText: string;
  summaryHash: string;
}

export interface SummarizeSystemInput {
  repoId: string;
  repoName: string;
  languages: readonly string[];
  packageRoots: readonly string[];
  entrypoints: readonly string[];
  modules: readonly SystemModuleSummaryInput[];
}

export interface SummarizeSystemOptions {
  input: SummarizeSystemInput;
  llm: LlmClient;
  budgetGuard?: SummaryBudgetGuard;
  promptsDir?: string;
}

export interface SummarizeSystemResult {
  overview: SystemOverview;
  cacheHit: boolean;
  degraded: boolean;
  strippedModuleNames: string[];
  inputHash: string;
  promptVersion: string;
}

/**
 * Computes a Merkle-style input hash for the repository-level system overview,
 * combining repo metadata with every module's name and summaryHash.
 */
export function computeSystemOverviewInputHash(input: SummarizeSystemInput): string {
  const payload = JSON.stringify({
    repoName: input.repoName,
    languages: [...input.languages].sort(),
    packageRoots: [...input.packageRoots].sort(),
    entrypoints: [...input.entrypoints].sort(),
    modules: [...input.modules]
      .map((m) => ({ name: m.name, summaryHash: m.summaryHash }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * Filters `topModules` so only modules that actually exist in `existingModules`
 * are retained (case-insensitive match normalized to canonical module name).
 */
export function filterExistingTopModules(
  topModules: readonly { name: string; role: string }[],
  existingModules: readonly SystemModuleSummaryInput[],
): { valid: Array<{ name: string; role: string }>; stripped: string[] } {
  const byLowerName = new Map(existingModules.map((m) => [m.name.toLowerCase(), m]));
  const valid: Array<{ name: string; role: string }> = [];
  const stripped: string[] = [];
  const seen = new Set<string>();

  for (const item of topModules) {
    const matched = byLowerName.get(item.name.trim().toLowerCase());
    if (matched) {
      if (!seen.has(matched.name)) {
        seen.add(matched.name);
        valid.push({ name: matched.name, role: item.role });
      }
    } else {
      stripped.push(item.name);
    }
  }

  if (valid.length === 0 && existingModules.length > 0) {
    for (const mod of existingModules.slice(0, 5)) {
      valid.push({ name: mod.name, role: mod.summaryText });
    }
  }

  return { valid, stripped };
}

/**
 * Produces a repository-level system overview from module summaries, package roots,
 * entrypoints, and languages, cross-checking that all referenced `topModules` exist.
 */
export async function summarizeSystem(
  db: DatabaseClient['db'],
  options: SummarizeSystemOptions,
): Promise<SummarizeSystemResult> {
  const { input } = options;
  const inputHash = computeSystemOverviewInputHash(input);

  const moduleSummariesText =
    input.modules.length > 0
      ? [...input.modules]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((m) => `- ${m.name}: ${m.summaryText}`)
          .join('\n')
      : 'none';

  const prompt = await renderSummaryPrompt(
    'system',
    {
      repoName: input.repoName,
      languages: input.languages.length > 0 ? [...input.languages].sort().join(', ') : 'unknown',
      packageRoots: input.packageRoots.length > 0 ? [...input.packageRoots].sort().join(', ') : '.',
      entrypoints: input.entrypoints.length > 0 ? [...input.entrypoints].sort().join(', ') : 'none',
      moduleSummaries: moduleSummariesText,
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
        eq(summaries.targetType, 'system'),
        eq(summaries.targetId, input.repoId),
        eq(summaries.promptVersion, prompt.promptVersion),
      ),
    )
    .limit(1);

  const cachedRow = existing[0];
  if (cachedRow && cachedRow.inputHash === inputHash) {
    const parsed = SystemOverviewSchema.safeParse(cachedRow.content);
    if (parsed.success) {
      return {
        overview: parsed.data,
        cacheHit: true,
        degraded: false,
        strippedModuleNames: [],
        inputHash,
        promptVersion: prompt.promptVersion,
      };
    }
  }

  const estimatedTokens = Math.ceil(prompt.rendered.length / 4) + 384;
  if (options.budgetGuard && !options.budgetGuard.canSpend(estimatedTokens)) {
    const fallbackModules =
      input.modules.length > 0
        ? input.modules.slice(0, 5).map((m) => ({ name: m.name, role: m.summaryText }))
        : [{ name: 'Core', role: `Primary code in ${input.repoName}` }];
    const fallback: SystemOverview = {
      purpose: `Repository ${input.repoName} written in ${input.languages.join(', ') || 'source code'}.`,
      architectureStyle: 'modular repository',
      topModules: fallbackModules,
      techStack: input.languages.length > 0 ? [...input.languages] : ['unknown'],
      mentions: [input.repoName, ...fallbackModules.map((m) => m.name)],
    };
    return {
      overview: fallback,
      cacheHit: false,
      degraded: true,
      strippedModuleNames: [],
      inputHash,
      promptVersion: prompt.promptVersion,
    };
  }

  const chatResult = await chatJson(options.llm, SystemOverviewSchema, {
    system:
      'You are a codebase documentation assistant. Return only valid JSON matching the requested schema.',
    messages: [{ role: 'user', content: prompt.rendered }],
    maxTokens: 768,
    temperature: 0,
  });

  const reportedTokens =
    chatResult.response.usage.inputTokens + chatResult.response.usage.outputTokens;
  options.budgetGuard?.recordUsage(reportedTokens > 0 ? reportedTokens : estimatedTokens);

  const { valid, stripped } = filterExistingTopModules(chatResult.data.topModules, input.modules);
  const finalOverview: SystemOverview = {
    ...chatResult.data,
    topModules: valid,
  };

  await db
    .insert(summaries)
    .values({
      repoId: input.repoId,
      targetType: 'system',
      targetId: input.repoId,
      promptVersion: prompt.promptVersion,
      inputHash,
      modelClass: 'reasoning',
      provider: chatResult.response.provider,
      model: chatResult.response.model,
      content: finalOverview,
    })
    .onConflictDoUpdate({
      target: [summaries.targetType, summaries.targetId, summaries.promptVersion],
      set: {
        inputHash,
        modelClass: 'reasoning',
        provider: chatResult.response.provider,
        model: chatResult.response.model,
        content: finalOverview,
        createdAt: new Date(),
      },
    });

  return {
    overview: finalOverview,
    cacheHit: false,
    degraded: false,
    strippedModuleNames: stripped,
    inputHash,
    promptVersion: prompt.promptVersion,
  };
}
