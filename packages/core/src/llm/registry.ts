import { z } from 'zod';
import { ConfigError } from '../errors.js';
import type { LlmChatRequest } from './types.js';

export const ModelPoolSchema = z.enum(['bulk', 'long']);
export type ModelPool = z.infer<typeof ModelPoolSchema>;

export const PrivacyClassSchema = z.enum(['local', 'hosted-free', 'hosted-free-may-train']);
export type PrivacyClass = z.infer<typeof PrivacyClassSchema>;

export const ProviderEntrySchema = z
  .object({
    name: z.string().min(1),
    baseURL: z.string().url(),
    keyEnvVar: z.string().min(1).nullable().optional(),
    model: z.string().min(1),
    pools: z.array(ModelPoolSchema).min(1),
    rpm: z.custom<number>(
      (v) => typeof v === 'number' && !Number.isNaN(v) && v > 0,
      'must be a positive number or Infinity',
    ),
    rpd: z.number().int().positive().nullable().optional(),
    tpd: z.number().int().positive().nullable().optional(),
    maxContext: z.number().int().positive(),
    jsonMode: z.boolean(),
    privacy: PrivacyClassSchema,
  })
  .strict();

export type ProviderEntry = z.infer<typeof ProviderEntrySchema>;

export const ProviderRegistrySchema = z.array(ProviderEntrySchema);

/**
 * Default free-first provider catalog. Model IDs and endpoints live strictly here
 * in config and can be overridden via `loadProviderRegistry(customEntries)`.
 */
export const DEFAULT_PROVIDER_ENTRIES: readonly ProviderEntry[] = [
  {
    name: 'nvidia',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    keyEnvVar: 'NVIDIA_API_KEY',
    model: 'meta/llama-3.1-70b-instruct',
    pools: ['bulk', 'long'],
    rpm: 40,
    rpd: null,
    tpd: null,
    maxContext: 32_000,
    jsonMode: false,
    privacy: 'hosted-free',
  },
  {
    name: 'gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyEnvVar: 'GEMINI_API_KEY',
    model: 'gemini-2.0-flash',
    pools: ['long'],
    rpm: 10,
    rpd: null,
    tpd: null,
    maxContext: 1_000_000,
    jsonMode: true,
    privacy: 'hosted-free-may-train',
  },
  {
    name: 'groq',
    baseURL: 'https://api.groq.com/openai/v1',
    keyEnvVar: 'GROQ_API_KEY',
    model: 'llama-3.1-8b-instant',
    pools: ['bulk'],
    rpm: 30,
    rpd: 14_400,
    tpd: null,
    maxContext: 8_000,
    jsonMode: true,
    privacy: 'hosted-free',
  },
  {
    name: 'openrouter',
    baseURL: 'https://openrouter.ai/api/v1',
    keyEnvVar: 'OPENROUTER_API_KEY',
    model: 'meta-llama/llama-3.1-8b-instruct:free',
    pools: ['bulk', 'long'],
    rpm: 20,
    rpd: 50,
    tpd: null,
    maxContext: 32_000,
    jsonMode: false,
    privacy: 'hosted-free-may-train',
  },
  {
    name: 'ollama',
    baseURL: 'http://localhost:11434/v1',
    keyEnvVar: null,
    model: 'llama3.2',
    pools: ['bulk', 'long'],
    rpm: Number.POSITIVE_INFINITY,
    rpd: null,
    tpd: null,
    maxContext: 16_000,
    jsonMode: false,
    privacy: 'local',
  },
];

/**
 * Estimates the token count of an `LlmChatRequest` (~4 chars per token).
 *
 * @param request - Chat completion request.
 * @returns Conservative estimated total tokens (prompt + requested `maxTokens`).
 */
export function estimateRequestTokens(request: LlmChatRequest): number {
  const chars =
    request.system.length + request.messages.reduce((sum, m) => sum + m.content.length, 0);
  return Math.ceil(chars / 4) + request.maxTokens;
}

/**
 * Validated registry of LLM providers with pool, context-size, and privacy filtering.
 */
export class ProviderRegistry {
  public readonly entries: readonly ProviderEntry[];

  /**
   * Validates and constructs a `ProviderRegistry`.
   *
   * @param rawEntries - Array of raw provider definitions.
   * @throws {ConfigError} When any provider entry is invalid or has unknown fields.
   */
  public constructor(rawEntries: unknown = DEFAULT_PROVIDER_ENTRIES) {
    const parsed = ProviderRegistrySchema.safeParse(rawEntries);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(
        (i) => `${i.path.join('.') || 'registry'}: ${i.message}`,
      );
      throw new ConfigError(issues);
    }
    this.entries = parsed.data;
  }

  /**
   * Selects eligible providers for a pool, respecting `localOnly`, configured API keys,
   * and `maxContext` against the estimated request token count.
   *
   * @param options - Pool name, `localOnly` flag, env map for API keys, and optional `estimatedTokens`.
   * @returns Ordered list of eligible `ProviderEntry` records.
   */
  public selectEligible(options: {
    readonly pool: ModelPool;
    readonly localOnly: boolean;
    readonly env?: Record<string, string | undefined>;
    readonly estimatedTokens?: number;
  }): ProviderEntry[] {
    const env = options.env ?? process.env;
    const tokens = options.estimatedTokens ?? 0;

    return this.entries.filter((entry) => {
      if (!entry.pools.includes(options.pool)) {
        return false;
      }
      if (options.localOnly && entry.privacy !== 'local') {
        return false;
      }
      if (tokens > entry.maxContext) {
        return false;
      }
      if (entry.keyEnvVar && (!env[entry.keyEnvVar] || env[entry.keyEnvVar]?.trim() === '')) {
        return false;
      }
      return true;
    });
  }
}
