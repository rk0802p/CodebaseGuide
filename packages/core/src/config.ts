import { z } from 'zod';
import { ConfigError } from './errors.js';

const postgresUrlSchema = z
  .string('is required')
  .min(1, 'must not be empty')
  .refine(
    (val) => val.startsWith('postgres://') || val.startsWith('postgresql://'),
    'must be a postgres:// or postgresql:// connection string',
  );

const nonEmptyOptional = z
  .string()
  .optional()
  .transform((val) => (val !== undefined && val.trim().length > 0 ? val.trim() : undefined));

const booleanFlag = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((val) => val === 'true' || val === '1');

const envSchema = z.object({
  DATABASE_URL: postgresUrlSchema,
  TEST_DATABASE_URL: postgresUrlSchema.optional(),
  EXPECTED_EMBEDDING_DIM: z.coerce.number().int().positive().default(768),
  EMBEDDING_PROVIDER: z.enum(['ollama', 'fake']).default('ollama'),
  OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434/v1'),
  OLLAMA_EMBED_MODEL: z.string().min(1).default('nomic-embed-text'),
  LOCAL_ONLY: booleanFlag,
  GEMINI_API_KEY: nonEmptyOptional,
  GROQ_API_KEY: nonEmptyOptional,
  OPENROUTER_API_KEY: nonEmptyOptional,
  NVIDIA_API_KEY: nonEmptyOptional,
  CEREBRAS_API_KEY: nonEmptyOptional,
  MAX_REPO_SIZE_MB: z.coerce.number().int().positive().default(200),
  MAX_FILE_COUNT: z.coerce.number().int().positive().default(10_000),
  MAX_FILE_BYTES: z.coerce.number().int().positive().default(524_288),
  CLONE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  PARSE_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  PER_JOB_LLM_TOKEN_BUDGET: z.coerce.number().int().positive().default(500_000),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().max(32).default(2),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export interface AppLimits {
  readonly maxRepoSizeMb: number;
  readonly maxFileCount: number;
  readonly maxFileBytes: number;
  readonly cloneTimeoutMs: number;
  readonly parseTimeoutMs: number;
  readonly perJobLlmTokenBudget: number;
}

export interface AppConfig {
  readonly databaseUrl: string;
  readonly testDatabaseUrl: string | undefined;
  readonly expectedEmbeddingDim: number;
  readonly embeddingProvider: 'ollama' | 'fake';
  readonly ollamaBaseUrl: string;
  readonly ollamaEmbedModel: string;
  readonly localOnly: boolean;
  readonly apiKeys: {
    readonly gemini: string | undefined;
    readonly groq: string | undefined;
    readonly openrouter: string | undefined;
    readonly nvidia: string | undefined;
    readonly cerebras: string | undefined;
  };
  readonly limits: AppLimits;
  readonly workerConcurrency: number;
  readonly logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
}

/**
 * Parses and validates environment variables into a typed `AppConfig` object.
 *
 * @param env - Raw environment map (defaults to `process.env`).
 * @returns Validated `AppConfig` with defaults applied for optional values.
 * @throws {ConfigError} When any required variable is missing or invalid.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const key = issue.path.length > 0 ? issue.path.join('.') : 'env';
      return `${key}: ${issue.message}`;
    });
    throw new ConfigError(issues);
  }

  const d = parsed.data;
  return {
    databaseUrl: d.DATABASE_URL,
    testDatabaseUrl: d.TEST_DATABASE_URL,
    expectedEmbeddingDim: d.EXPECTED_EMBEDDING_DIM,
    embeddingProvider: d.EMBEDDING_PROVIDER,
    ollamaBaseUrl: d.OLLAMA_BASE_URL,
    ollamaEmbedModel: d.OLLAMA_EMBED_MODEL,
    localOnly: d.LOCAL_ONLY,
    apiKeys: {
      gemini: d.GEMINI_API_KEY,
      groq: d.GROQ_API_KEY,
      openrouter: d.OPENROUTER_API_KEY,
      nvidia: d.NVIDIA_API_KEY,
      cerebras: d.CEREBRAS_API_KEY,
    },
    limits: {
      maxRepoSizeMb: d.MAX_REPO_SIZE_MB,
      maxFileCount: d.MAX_FILE_COUNT,
      maxFileBytes: d.MAX_FILE_BYTES,
      cloneTimeoutMs: d.CLONE_TIMEOUT_MS,
      parseTimeoutMs: d.PARSE_TIMEOUT_MS,
      perJobLlmTokenBudget: d.PER_JOB_LLM_TOKEN_BUDGET,
    },
    workerConcurrency: d.WORKER_CONCURRENCY,
    logLevel: d.LOG_LEVEL,
  };
}
