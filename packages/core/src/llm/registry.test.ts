import { describe, expect, it } from 'vitest';
import { ConfigError } from '../errors.js';
import { DEFAULT_PROVIDER_ENTRIES, ProviderRegistry } from './registry.js';

describe('ProviderRegistry', () => {
  it('validates default provider entries including nvidia and rejects unknown fields', () => {
    const registry = new ProviderRegistry(DEFAULT_PROVIDER_ENTRIES);
    expect(registry.entries.some((e) => e.name === 'nvidia')).toBe(true);

    expect(
      () =>
        new ProviderRegistry([
          {
            ...DEFAULT_PROVIDER_ENTRIES[0],
            unexpectedField: true,
          },
        ]),
    ).toThrowError(ConfigError);

    expect(() => new ProviderRegistry([{ name: 'bad' }])).toThrowError(ConfigError);
  });

  it('filters out providers whose maxContext is smaller than the prompt', () => {
    const registry = new ProviderRegistry(DEFAULT_PROVIDER_ENTRIES);
    const env = {
      NVIDIA_API_KEY: 'nvapi-test',
      GEMINI_API_KEY: 'gem-test',
      GROQ_API_KEY: 'groq-test',
    };

    // groq has maxContext 8_000, nvidia has 32_000
    const bulkProviders = registry.selectEligible({
      pool: 'bulk',
      localOnly: false,
      env,
      estimatedTokens: 12_000,
    });
    const names = bulkProviders.map((p) => p.name);
    expect(names).not.toContain('groq');
    expect(names).toContain('nvidia');
    expect(names).toContain('ollama');
  });

  it('filters out all non-local providers when LOCAL_ONLY is true', () => {
    const registry = new ProviderRegistry(DEFAULT_PROVIDER_ENTRIES);
    const env = {
      NVIDIA_API_KEY: 'nvapi-test',
      GEMINI_API_KEY: 'gem-test',
      GROQ_API_KEY: 'groq-test',
      OPENROUTER_API_KEY: 'or-test',
    };

    const eligible = registry.selectEligible({
      pool: 'long',
      localOnly: true,
      env,
      estimatedTokens: 1_000,
    });

    expect(eligible.map((p) => p.name)).toEqual(['ollama']);
  });
});
