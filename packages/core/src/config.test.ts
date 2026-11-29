import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { ConfigError } from './errors.js';

const VALID_BASE_ENV = {
  DATABASE_URL: 'postgresql://codetour:secret@localhost:5432/codetour_dev',
};

describe('loadConfig', () => {
  it('parses a minimal valid env and applies numeric defaults', () => {
    const cfg = loadConfig(VALID_BASE_ENV);

    expect(cfg.databaseUrl).toBe(VALID_BASE_ENV.DATABASE_URL);
    expect(cfg.testDatabaseUrl).toBeUndefined();
    expect(cfg.expectedEmbeddingDim).toBe(768);
    expect(cfg.embeddingProvider).toBe('ollama');
    expect(cfg.localOnly).toBe(false);
    expect(cfg.limits).toEqual({
      maxRepoSizeMb: 200,
      maxFileCount: 10_000,
      maxFileBytes: 524_288,
      cloneTimeoutMs: 60_000,
      parseTimeoutMs: 5_000,
      perJobLlmTokenBudget: 500_000,
    });
    expect(typeof cfg.limits.maxRepoSizeMb).toBe('number');
    expect(typeof cfg.limits.parseTimeoutMs).toBe('number');
  });

  it('parses explicit overrides and trims optional API keys', () => {
    const cfg = loadConfig({
      ...VALID_BASE_ENV,
      TEST_DATABASE_URL: 'postgresql://codetour:secret@localhost:5432/codetour_test',
      EXPECTED_EMBEDDING_DIM: '1024',
      LOCAL_ONLY: 'true',
      GEMINI_API_KEY: '  fake-key  ',
      GROQ_API_KEY: '',
      MAX_FILE_COUNT: '500',
      LOG_LEVEL: 'debug',
    });

    expect(cfg.testDatabaseUrl).toBe('postgresql://codetour:secret@localhost:5432/codetour_test');
    expect(cfg.expectedEmbeddingDim).toBe(1024);
    expect(cfg.localOnly).toBe(true);
    expect(cfg.apiKeys.gemini).toBe('fake-key');
    expect(cfg.apiKeys.groq).toBeUndefined();
    expect(cfg.limits.maxFileCount).toBe(500);
    expect(cfg.logLevel).toBe('debug');
  });

  it('throws ConfigError when DATABASE_URL is missing', () => {
    expect(() => loadConfig({})).toThrowError(ConfigError);
    try {
      loadConfig({});
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const ce = err as ConfigError;
      expect(ce.code).toBe('INVALID_CONFIG');
      expect(ce.message).toContain('DATABASE_URL');
    }
  });

  it('throws ConfigError when DATABASE_URL is not a postgres URL', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://localhost/db' })).toThrowError(ConfigError);
  });

  it('throws ConfigError when numeric limits are invalid or non-positive', () => {
    expect(() =>
      loadConfig({
        ...VALID_BASE_ENV,
        MAX_REPO_SIZE_MB: '-5',
        EXPECTED_EMBEDDING_DIM: 'not-a-number',
      }),
    ).toThrowError(ConfigError);
  });

  it('throws ConfigError when LOCAL_ONLY or OLLAMA_BASE_URL is invalid', () => {
    expect(() =>
      loadConfig({
        ...VALID_BASE_ENV,
        LOCAL_ONLY: 'maybe',
        OLLAMA_BASE_URL: 'not-a-url',
      }),
    ).toThrowError(ConfigError);
  });
});
