import { OpenAiCompatClient } from './openai-compat.js';
import { DEFAULT_PROVIDER_ENTRIES, type ProviderEntry } from './registry.js';
import { LlmError } from './types.js';

export type ProviderCheckStatus = 'ok' | 'not_configured' | 'skipped_local_only' | 'error';

export interface ProviderHealthResult {
  readonly provider: string;
  readonly model: string;
  readonly status: ProviderCheckStatus;
  readonly latencyMs: number | undefined;
  readonly missingKeyEnvVar: string | undefined;
  readonly errorMessage: string | undefined;
}

export interface CheckProvidersOptions {
  readonly entries?: readonly ProviderEntry[];
  readonly env?: Record<string, string | undefined>;
  readonly localOnly?: boolean;
  readonly timeoutMs?: number;
}

/**
 * Pings each configured LLM provider with a minimal prompt and returns structured
 * status and latency results without ever exposing API keys.
 *
 * @param options - Provider list, env map, `localOnly` flag, and per-provider timeout.
 * @returns Array of `ProviderHealthResult` in registry order.
 */
export async function checkProviders(
  options: CheckProvidersOptions = {},
): Promise<ProviderHealthResult[]> {
  const entries = options.entries ?? DEFAULT_PROVIDER_ENTRIES;
  const env = options.env ?? process.env;
  const localOnly = options.localOnly ?? env.LOCAL_ONLY === 'true';
  const timeoutMs = options.timeoutMs ?? 5_000;

  const results: ProviderHealthResult[] = [];

  for (const entry of entries) {
    if (localOnly && entry.privacy !== 'local') {
      results.push({
        provider: entry.name,
        model: entry.model,
        status: 'skipped_local_only',
        latencyMs: undefined,
        missingKeyEnvVar: undefined,
        errorMessage: 'LOCAL_ONLY=true',
      });
      continue;
    }

    const apiKey = entry.keyEnvVar ? env[entry.keyEnvVar]?.trim() : undefined;
    if (entry.keyEnvVar && (!apiKey || apiKey.length === 0)) {
      results.push({
        provider: entry.name,
        model: entry.model,
        status: 'not_configured',
        latencyMs: undefined,
        missingKeyEnvVar: entry.keyEnvVar,
        errorMessage: undefined,
      });
      continue;
    }

    const client = new OpenAiCompatClient({
      provider: entry.name,
      baseURL: entry.baseURL,
      apiKey,
      model: entry.model,
      timeoutMs,
    });

    const start = Date.now();
    try {
      await client.chat({
        system: 'Reply with OK.',
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 5,
        temperature: 0,
      });
      results.push({
        provider: entry.name,
        model: entry.model,
        status: 'ok',
        latencyMs: Date.now() - start,
        missingKeyEnvVar: undefined,
        errorMessage: undefined,
      });
    } catch (err) {
      const msg =
        err instanceof LlmError
          ? `${err.kind}${err.statusCode ? ` (${err.statusCode})` : ''}`
          : err instanceof Error
            ? err.message
            : String(err);
      results.push({
        provider: entry.name,
        model: entry.model,
        status: 'error',
        latencyMs: Date.now() - start,
        missingKeyEnvVar: undefined,
        errorMessage: msg,
      });
    }
  }

  return results;
}

/**
 * Formats `ProviderHealthResult[]` into a human-readable CLI table without secrets.
 *
 * @param results - Results returned by `checkProviders()`.
 * @returns Multi-line formatted report string.
 */
export function formatHealthCheckReport(results: readonly ProviderHealthResult[]): string {
  const lines = ['Provider Health Check:', ''];
  for (const r of results) {
    if (r.status === 'ok') {
      lines.push(`  [OK]   ${r.provider.padEnd(12)} ${r.model} (${r.latencyMs ?? 0}ms)`);
    } else if (r.status === 'not_configured') {
      lines.push(
        `  [SKIP] ${r.provider.padEnd(12)} not configured (missing ${r.missingKeyEnvVar ?? 'API key'})`,
      );
    } else if (r.status === 'skipped_local_only') {
      lines.push(`  [SKIP] ${r.provider.padEnd(12)} skipped (LOCAL_ONLY=true)`);
    } else {
      lines.push(
        `  [FAIL] ${r.provider.padEnd(12)} ${r.model} (${r.latencyMs ?? 0}ms) — ${r.errorMessage ?? 'unknown error'}`,
      );
    }
  }
  return lines.join('\n');
}
