import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { summaries } from '../db/schema.js';
import { chatJson } from '../llm/json.js';
import type { LlmClient } from '../llm/types.js';
import { renderSummaryPrompt } from './prompts.js';
import { type FileSummary, FileSummarySchema } from './schemas.js';
import type { SummaryBudgetGuard } from './symbol-summarizer.js';

export interface FileSymbolSummaryInput {
  qualifiedName: string;
  kind: string;
  signature: string;
  exported: boolean;
  summaryText?: string;
  summaryHash?: string;
}

export interface FileDependencyInput {
  path: string;
  contentHash: string;
}

export interface SummarizeFileInput {
  repoId: string;
  fileId: string;
  filePath: string;
  language: string;
  sizeBytes: number;
  lineCount: number;
  contentHash: string;
  isBarrelHint?: boolean;
  symbols: readonly FileSymbolSummaryInput[];
  imports: readonly string[];
  dependencies?: readonly FileDependencyInput[];
}

export interface SummarizeFileOptions {
  input: SummarizeFileInput;
  llm: LlmClient;
  budgetGuard?: SummaryBudgetGuard;
  promptsDir?: string;
}

export interface SummarizeFileResult {
  summary: FileSummary;
  cacheHit: boolean;
  skipped: boolean;
  skipReason?: string;
  degraded: boolean;
  inputHash: string;
  promptVersion: string;
}

const CONFIG_LANGUAGES = new Set(['json', 'yaml', 'toml', 'text']);
const BARREL_FILE_RE = /(?:^|\/)(?:index\.(?:ts|tsx|js|jsx|mjs|cjs)|__init__\.py)$/i;

/**
 * Determines whether a file is trivial (tiny config, barrel re-export, or near-empty)
 * and should receive a deterministic template summary without an LLM call.
 */
export function evaluateFileSkipRule(
  input: SummarizeFileInput,
): { skip: true; reason: string } | { skip: false } {
  if (input.isBarrelHint || (BARREL_FILE_RE.test(input.filePath) && input.symbols.length === 0)) {
    return { skip: true, reason: 'barrel_file' };
  }
  if (
    CONFIG_LANGUAGES.has(input.language) &&
    input.sizeBytes <= 512 &&
    input.symbols.length === 0
  ) {
    return { skip: true, reason: 'tiny_config' };
  }
  if (input.lineCount <= 3 && input.symbols.length === 0) {
    return { skip: true, reason: 'tiny_file' };
  }
  return { skip: false };
}

/**
 * Computes a Merkle-style input hash for a file summary, incorporating the file's
 * own contentHash, symbol signatures/summary hashes, imports, and dependency hashes.
 */
export function computeFileSummaryInputHash(input: SummarizeFileInput): string {
  const payload = JSON.stringify({
    filePath: input.filePath,
    language: input.language,
    contentHash: input.contentHash,
    symbols: [...input.symbols]
      .map((s) => ({
        qualifiedName: s.qualifiedName,
        kind: s.kind,
        signature: s.signature,
        exported: s.exported,
        summaryHash: s.summaryHash ?? null,
      }))
      .sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName)),
    imports: [...input.imports].sort(),
    dependencies: [...(input.dependencies ?? [])]
      .map((d) => ({ path: d.path, contentHash: d.contentHash }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function buildTemplateFileSummary(input: SummarizeFileInput, reason: string): FileSummary {
  const exportsList = input.symbols.filter((s) => s.exported).map((s) => s.qualifiedName);
  const depsList = [...input.imports];
  const mentions = Array.from(new Set([input.filePath, ...exportsList]));

  let purpose = `Source file ${input.filePath} (${input.language}, ${input.lineCount} lines).`;
  if (reason === 'barrel_file') {
    purpose = `Barrel module ${input.filePath} re-exporting ${depsList.length > 0 ? depsList.join(', ') : 'module members'}.`;
  } else if (reason === 'tiny_config') {
    purpose = `Small ${input.language} configuration file ${input.filePath} (${input.sizeBytes} bytes).`;
  } else if (reason === 'tiny_file') {
    purpose = `Minimal file ${input.filePath} (${input.lineCount} lines).`;
  }

  return {
    purpose,
    keyExports: exportsList,
    dependencies: depsList,
    mentions,
  };
}

/**
 * Summarizes a file from its symbol signatures/summaries, imports, and exports.
 * Skips trivial/barrel files with a deterministic template, caches by `input_hash + prompt_version`,
 * and degrades gracefully when the budget guard is exhausted.
 */
export async function summarizeFile(
  db: DatabaseClient['db'],
  options: SummarizeFileOptions,
): Promise<SummarizeFileResult> {
  const { input } = options;
  const inputHash = computeFileSummaryInputHash(input);

  const importsText = input.imports.length > 0 ? [...input.imports].sort().join('\n') : 'none';
  const symbolsText =
    input.symbols.length > 0
      ? input.symbols
          .map((s) => {
            const exp = s.exported ? '[exported] ' : '';
            const sum = s.summaryText ? ` — ${s.summaryText}` : '';
            return `${exp}${s.kind} ${s.qualifiedName}: ${s.signature}${sum}`;
          })
          .join('\n')
      : 'none';

  const prompt = await renderSummaryPrompt(
    'file',
    {
      filePath: input.filePath,
      language: input.language,
      imports: importsText,
      symbols: symbolsText,
    },
    options.promptsDir,
  );

  const existing = await db
    .select({
      inputHash: summaries.inputHash,
      provider: summaries.provider,
      content: summaries.content,
    })
    .from(summaries)
    .where(
      and(
        eq(summaries.targetType, 'file'),
        eq(summaries.targetId, input.fileId),
        eq(summaries.promptVersion, prompt.promptVersion),
      ),
    )
    .limit(1);

  const cachedRow = existing[0];
  if (cachedRow && cachedRow.inputHash === inputHash) {
    const parsed = FileSummarySchema.safeParse(cachedRow.content);
    if (parsed.success) {
      return {
        summary: parsed.data,
        cacheHit: true,
        skipped: cachedRow.provider === 'template',
        degraded: false,
        inputHash,
        promptVersion: prompt.promptVersion,
      };
    }
  }

  const skipCheck = evaluateFileSkipRule(input);
  if (skipCheck.skip) {
    const templateSummary = buildTemplateFileSummary(input, skipCheck.reason);
    await db
      .insert(summaries)
      .values({
        repoId: input.repoId,
        targetType: 'file',
        targetId: input.fileId,
        promptVersion: prompt.promptVersion,
        inputHash,
        modelClass: 'template',
        provider: 'template',
        model: 'template-v1',
        content: templateSummary,
      })
      .onConflictDoUpdate({
        target: [summaries.targetType, summaries.targetId, summaries.promptVersion],
        set: {
          inputHash,
          modelClass: 'template',
          provider: 'template',
          model: 'template-v1',
          content: templateSummary,
          createdAt: new Date(),
        },
      });

    return {
      summary: templateSummary,
      cacheHit: false,
      skipped: true,
      skipReason: skipCheck.reason,
      degraded: false,
      inputHash,
      promptVersion: prompt.promptVersion,
    };
  }

  const estimatedTokens = Math.ceil(prompt.rendered.length / 4) + 256;
  if (options.budgetGuard && !options.budgetGuard.canSpend(estimatedTokens)) {
    return {
      summary: buildTemplateFileSummary(input, 'budget_degraded'),
      cacheHit: false,
      skipped: false,
      degraded: true,
      inputHash,
      promptVersion: prompt.promptVersion,
    };
  }

  const chatResult = await chatJson(options.llm, FileSummarySchema, {
    system:
      'You are a codebase documentation assistant. Return only valid JSON matching the requested schema.',
    messages: [{ role: 'user', content: prompt.rendered }],
    maxTokens: 512,
    temperature: 0,
  });

  const reportedTokens =
    chatResult.response.usage.inputTokens + chatResult.response.usage.outputTokens;
  options.budgetGuard?.recordUsage(reportedTokens > 0 ? reportedTokens : estimatedTokens);

  await db
    .insert(summaries)
    .values({
      repoId: input.repoId,
      targetType: 'file',
      targetId: input.fileId,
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
    skipped: false,
    degraded: false,
    inputHash,
    promptVersion: prompt.promptVersion,
  };
}
