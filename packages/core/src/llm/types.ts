import { AppError } from '../errors.js';

export type LlmRole = 'user' | 'assistant';

export interface LlmMessage {
  readonly role: LlmRole;
  readonly content: string;
}

export interface LlmChatRequest {
  readonly system: string;
  readonly messages: readonly LlmMessage[];
  readonly json?: boolean;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly signal?: AbortSignal;
}

export interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface LlmChatResponse {
  readonly text: string;
  readonly usage: LlmUsage;
  readonly provider: string;
  readonly model: string;
}

/**
 * Provider-agnostic chat completion interface.
 */
export interface LlmClient {
  /**
   * Executes a single chat completion request.
   *
   * @param request - System prompt, messages, token/temperature limits, and optional abort signal.
   * @returns Generated text, token usage, and resolved provider/model identifiers.
   * @throws {LlmError} When the provider returns an error, times out, or is aborted.
   */
  chat(request: LlmChatRequest): Promise<LlmChatResponse>;
}

export type LlmErrorKind = 'rate_limit' | 'server' | 'auth' | 'bad_request' | 'timeout';

export interface LlmErrorOptions {
  readonly kind: LlmErrorKind;
  readonly message: string;
  readonly provider?: string;
  readonly model?: string;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

/**
 * Typed error thrown by LLM provider clients with a normalized failure `kind`.
 */
export class LlmError extends AppError {
  public readonly kind: LlmErrorKind;
  public readonly provider: string | undefined;
  public readonly model: string | undefined;
  public readonly statusCode: number | undefined;
  public readonly retryAfterMs: number | undefined;

  /**
   * Creates an `LlmError` with a stable `LLM_<KIND>` error code.
   *
   * @param options - Failure classification, message, and optional HTTP/retry metadata.
   */
  public constructor(options: LlmErrorOptions) {
    super(`LLM_${options.kind.toUpperCase()}`, options.message, {
      cause: options.cause,
    });
    this.kind = options.kind;
    this.provider = options.provider;
    this.model = options.model;
    this.statusCode = options.statusCode;
    this.retryAfterMs = options.retryAfterMs;
  }

  /**
   * Returns `true` if this error kind is transient and safe to retry.
   */
  public isRetryable(): boolean {
    return this.kind === 'rate_limit' || this.kind === 'server' || this.kind === 'timeout';
  }
}
