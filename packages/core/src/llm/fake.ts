import { createHash } from 'node:crypto';
import type { Embedder } from './embedder.js';
import { type LlmChatRequest, type LlmChatResponse, type LlmClient, LlmError } from './types.js';

export type FakeLlmScriptedStep =
  | { readonly kind: 'response'; readonly text: string }
  | { readonly kind: 'error'; readonly error: LlmError };

export interface FakeLlmOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly scripted?: readonly FakeLlmScriptedStep[];
}

/**
 * Deterministic offline fake `LlmClient` for tests. Supports scripted response/error
 * sequences and otherwise returns deterministic output keyed by a SHA-256 hash of input.
 */
export class FakeLlm implements LlmClient {
  public readonly provider: string;
  public readonly model: string;
  public callCount = 0;
  public readonly calls: LlmChatRequest[] = [];
  private readonly queue: FakeLlmScriptedStep[];

  /**
   * Creates a `FakeLlm` instance.
   *
   * @param options - Optional provider/model labels and scripted response/error queue.
   */
  public constructor(options: FakeLlmOptions = {}) {
    this.provider = options.provider ?? 'fake-llm';
    this.model = options.model ?? 'fake-model-v1';
    this.queue = [...(options.scripted ?? [])];
  }

  /**
   * Returns a scripted step if queued, otherwise a deterministic hash-based response.
   *
   * @param request - Chat completion request.
   * @returns Deterministic `LlmChatResponse`.
   * @throws {LlmError} If the next scripted step is an error or the request is aborted.
   */
  public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    if (request.signal?.aborted) {
      throw new LlmError({
        kind: 'timeout',
        message: 'FakeLlm request aborted',
        provider: this.provider,
        model: this.model,
      });
    }

    this.callCount += 1;
    this.calls.push(request);

    const next = this.queue.shift();
    if (next) {
      if (next.kind === 'error') {
        throw next.error;
      }
      return {
        text: next.text,
        usage: {
          inputTokens: estimateTokens(request.system, request.messages),
          outputTokens: Math.max(1, Math.ceil(next.text.length / 4)),
        },
        provider: this.provider,
        model: this.model,
      };
    }

    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          system: request.system,
          messages: request.messages,
          json: request.json ?? false,
        }),
      )
      .digest('hex')
      .slice(0, 12);

    const text = request.json
      ? JSON.stringify({ deterministicHash: digest })
      : `fake-response:${digest}`;

    return {
      text,
      usage: {
        inputTokens: estimateTokens(request.system, request.messages),
        outputTokens: Math.max(1, Math.ceil(text.length / 4)),
      },
      provider: this.provider,
      model: this.model,
    };
  }
}

function estimateTokens(system: string, messages: LlmChatRequest['messages']): number {
  const totalChars = system.length + messages.reduce((sum, m) => sum + m.content.length, 0);
  return Math.max(1, Math.ceil(totalChars / 4));
}

/**
 * Deterministic offline fake `Embedder` producing unit-normalized vectors from SHA-256 hashes.
 */
export class FakeEmbedder implements Embedder {
  public readonly dimension: number;
  public callCount = 0;
  public readonly embeddedTexts: string[] = [];

  /**
   * Creates a `FakeEmbedder` with a fixed vector dimension.
   *
   * @param dimension - Output vector length (defaults to 768).
   */
  public constructor(dimension = 768) {
    if (!Number.isInteger(dimension) || dimension <= 0) {
      throw new Error(`Invalid embedding dimension: ${dimension}`);
    }
    this.dimension = dimension;
  }

  /**
   * Produces deterministic unit-normalized vectors for each input text.
   *
   * @param texts - Input texts to embed.
   * @returns Array of deterministic vectors of length `this.dimension`.
   */
  public async embed(texts: readonly string[]): Promise<number[][]> {
    this.callCount += 1;
    this.embeddedTexts.push(...texts);
    return texts.map((text) => hashToUnitVector(text, this.dimension));
  }
}

function hashToUnitVector(text: string, dim: number): number[] {
  const digest = createHash('sha256').update(text).digest();
  const vec = new Array<number>(dim);
  let normSq = 0;

  for (let i = 0; i < dim; i += 1) {
    const byte = digest[i % digest.length] ?? 0;
    // Map byte deterministically to [-1, 1] with index-based phase shift
    const val = ((byte + (i % 17)) % 255) / 127.5 - 1;
    vec[i] = val;
    normSq += val * val;
  }

  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < dim; i += 1) {
    vec[i] = (vec[i] ?? 0) / norm;
  }
  return vec;
}
