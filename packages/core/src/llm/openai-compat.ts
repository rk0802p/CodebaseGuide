import { z } from 'zod';
import {
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
  LlmError,
  type LlmErrorKind,
} from './types.js';

export interface OpenAiCompatClientOptions {
  readonly provider: string;
  readonly baseURL: string;
  readonly apiKey?: string | undefined;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly supportsJsonMode?: boolean;
  readonly fetchFn?: typeof fetch;
}

const chatCompletionResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().optional(),
      completion_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
  model: z.string().optional(),
});

/**
 * Parses a `Retry-After` HTTP header value into milliseconds.
 *
 * @param headerValue - Raw header value (integer seconds or HTTP date).
 * @param nowMs - Current timestamp in milliseconds (for testing).
 * @returns Delay in milliseconds, or `undefined` if absent/unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

function classifyHttpStatus(status: number): LlmErrorKind {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status >= 500) return 'server';
  if (status === 408) return 'timeout';
  return 'bad_request';
}

/**
 * OpenAI-compatible `/chat/completions` client supporting Gemini, Groq, OpenRouter,
 * Cerebras, NVIDIA NIM, and local Ollama.
 */
export class OpenAiCompatClient implements LlmClient {
  private readonly provider: string;
  private readonly baseURL: string;
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly supportsJsonMode: boolean;
  private readonly fetchFn: typeof fetch;

  /**
   * Creates an OpenAI-compatible client instance.
   *
   * @param options - Provider metadata, endpoint base URL, optional API key, model id, and timeout.
   */
  public constructor(options: OpenAiCompatClientOptions) {
    this.provider = options.provider;
    this.baseURL = options.baseURL.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.supportsJsonMode = options.supportsJsonMode ?? false;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * Sends a chat completion request to `<baseURL>/chat/completions`.
   *
   * @param request - Chat completion parameters.
   * @returns Normalized response text, token usage, and provider/model identifiers.
   * @throws {LlmError} Classified as `rate_limit`, `server`, `auth`, `bad_request`, or `timeout`.
   */
  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Request timed out after ${this.timeoutMs}ms`));
    }, this.timeoutMs);

    const onExternalAbort = () => {
      controller.abort(request.signal?.reason);
    };
    if (request.signal) {
      if (request.signal.aborted) {
        clearTimeout(timer);
        throw new LlmError({
          kind: 'timeout',
          message: 'Request aborted before start',
          provider: this.provider,
          model: this.model,
        });
      }
      request.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const body: Record<string, unknown> = {
        model: this.model,
        messages: [
          { role: 'system', content: request.system },
          ...request.messages.map((m) => ({ role: m.role, content: m.content })),
        ],
        max_tokens: request.maxTokens,
        temperature: request.temperature,
      };
      if (request.json && this.supportsJsonMode) {
        body.response_format = { type: 'json_object' };
      }

      const response = await this.fetchFn(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        const errBody = await response.text().catch(() => '');
        const kind = classifyHttpStatus(response.status);
        throw new LlmError({
          kind,
          message: `HTTP ${response.status} from ${this.provider}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`,
          provider: this.provider,
          model: this.model,
          statusCode: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (err) {
        throw new LlmError({
          kind: 'server',
          message: `Malformed JSON response from ${this.provider}`,
          provider: this.provider,
          model: this.model,
          cause: err,
        });
      }

      const parsed = chatCompletionResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new LlmError({
          kind: 'server',
          message: `Unexpected response schema from ${this.provider}: ${parsed.error.message}`,
          provider: this.provider,
          model: this.model,
        });
      }

      const text = parsed.data.choices[0]?.message.content ?? '';
      return {
        text,
        usage: {
          inputTokens: parsed.data.usage?.prompt_tokens ?? 0,
          outputTokens: parsed.data.usage?.completion_tokens ?? 0,
        },
        provider: this.provider,
        model: parsed.data.model ?? this.model,
      };
    } catch (err) {
      if (err instanceof LlmError) {
        throw err;
      }
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new LlmError({
          kind: 'timeout',
          message: `Request to ${this.provider} timed out or was aborted`,
          provider: this.provider,
          model: this.model,
          cause: err,
        });
      }
      throw new LlmError({
        kind: 'server',
        message: `Network error calling ${this.provider}: ${err instanceof Error ? err.message : String(err)}`,
        provider: this.provider,
        model: this.model,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
