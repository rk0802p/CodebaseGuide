import {
  type Embedder,
  FakeEmbedder,
  type LlmClient,
  OpenAiCompatEmbedder,
  answerRepoQuestion,
  createDb,
  loadConfig,
  renderVerifiedChatAnswer,
} from 'core';
import { NextResponse } from 'next/server';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_CHAT_QUESTION_CHARS = 2000;
export const MAX_CHAT_HISTORY_TURNS = 10;
export const MAX_CHAT_HISTORY_TURN_CHARS = 2000;

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Simple in-memory per-IP sliding-window rate limiter for chat requests.
 */
export class IpRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  public constructor(options?: { maxRequests?: number; windowMs?: number }) {
    this.maxRequests = options?.maxRequests ?? 20;
    this.windowMs = options?.windowMs ?? 60_000;
  }

  public check(ip: string, nowMs = Date.now()): RateLimitCheckResult {
    const cutoff = nowMs - this.windowMs;
    const recent = (this.hits.get(ip) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.maxRequests) {
      const oldest = recent[0] ?? nowMs;
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - nowMs);
      this.hits.set(ip, recent);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }
    recent.push(nowMs);
    this.hits.set(ip, recent);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  public reset(): void {
    this.hits.clear();
  }
}

export const defaultChatRateLimiter = new IpRateLimiter({
  maxRequests: 20,
  windowMs: 60_000,
});

function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.headers.get('x-real-ip')?.trim() || '127.0.0.1';
}

function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface ChatRouteDeps {
  connectionString?: string;
  embedder?: Embedder;
  llm?: LlmClient;
  rateLimiter?: IpRateLimiter;
  checkRepoExists?: (repoId: string) => Promise<boolean>;
}

/**
 * Handles `POST /api/repos/:id/chat` with input validation, per-IP rate limiting,
 * and ordered SSE events (`retrieval`, `claims`, `done`, `error`).
 */
export async function handlePostRepoChat(
  request: Request,
  repoId: string,
  deps?: ChatRouteDeps,
): Promise<Response> {
  if (!UUID_REGEX.test(repoId)) {
    return NextResponse.json({ error: 'Repository not found' }, { status: 404 });
  }

  const limiter = deps?.rateLimiter ?? defaultChatRateLimiter;
  const rateCheck = limiter.check(getClientIp(request));
  if (!rateCheck.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please retry later.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(rateCheck.retryAfterSeconds),
        },
      },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
  }

  const rawQuestion = (body as Record<string, unknown>).question;
  if (typeof rawQuestion !== 'string' || rawQuestion.trim().length === 0) {
    return NextResponse.json({ error: 'question must be a non-empty string' }, { status: 400 });
  }
  if (rawQuestion.length > MAX_CHAT_QUESTION_CHARS) {
    return NextResponse.json(
      { error: `question exceeds maximum length of ${MAX_CHAT_QUESTION_CHARS} characters` },
      { status: 400 },
    );
  }

  const rawHistory = (body as Record<string, unknown>).history;
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  if (rawHistory !== undefined) {
    if (!Array.isArray(rawHistory) || rawHistory.length > MAX_CHAT_HISTORY_TURNS) {
      return NextResponse.json(
        { error: `history must be an array of at most ${MAX_CHAT_HISTORY_TURNS} turns` },
        { status: 400 },
      );
    }
    for (const turn of rawHistory) {
      if (
        !turn ||
        typeof turn !== 'object' ||
        ((turn as Record<string, unknown>).role !== 'user' &&
          (turn as Record<string, unknown>).role !== 'assistant') ||
        typeof (turn as Record<string, unknown>).content !== 'string' ||
        ((turn as Record<string, unknown>).content as string).length > MAX_CHAT_HISTORY_TURN_CHARS
      ) {
        return NextResponse.json({ error: 'Invalid conversation history turn' }, { status: 400 });
      }
      history.push({
        role: (turn as { role: 'user' | 'assistant' }).role,
        content: (turn as { content: string }).content,
      });
    }
  }

  const config = deps?.connectionString ? undefined : loadConfig();
  const connectionString = deps?.connectionString ?? config?.databaseUrl;
  if (!connectionString) {
    return NextResponse.json({ error: 'Database connection not configured' }, { status: 500 });
  }

  const dbClient = createDb(connectionString);

  if (deps?.checkRepoExists) {
    const exists = await deps.checkRepoExists(repoId);
    if (!exists) {
      await dbClient.close().catch(() => undefined);
      return NextResponse.json({ error: 'Repository not found' }, { status: 404 });
    }
  }

  const embedder: Embedder =
    deps?.embedder ??
    (config?.embeddingProvider === 'fake'
      ? new FakeEmbedder(config.expectedEmbeddingDim)
      : new OpenAiCompatEmbedder({
          baseURL: config?.ollamaBaseUrl ?? 'http://localhost:11434/v1',
          model: config?.ollamaEmbedModel ?? 'nomic-embed-text',
          expectedDimension: config?.expectedEmbeddingDim ?? 768,
        }));

  const llm: LlmClient = deps?.llm ?? {
    chat: async () => {
      throw new Error('No LLM client configured for chat endpoint');
    },
  };

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const result = await answerRepoQuestion(dbClient.db, {
          repoId,
          question: rawQuestion.trim(),
          history,
          embedder,
          llm,
        });

        controller.enqueue(
          encoder.encode(
            formatSseEvent('retrieval', {
              count: result.retrievalCount,
              effectiveQuery: result.effectiveQuery,
              blocks: result.retrievedBlocks.map((b) => ({
                path: b.path,
                startLine: b.startLine,
                endLine: b.endLine,
              })),
            }),
          ),
        );

        controller.enqueue(
          encoder.encode(
            formatSseEvent('claims', {
              answer: result.answer,
              renderedMarkdown: renderVerifiedChatAnswer(result.answer),
            }),
          ),
        );

        controller.enqueue(
          encoder.encode(
            formatSseEvent('done', {
              llmCalled: result.llmCalled,
              removedClaimsCount: result.answer.removedClaimsCount,
              fallbackUsed: result.answer.fallbackUsed,
            }),
          ),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Chat processing failed';
        controller.enqueue(
          encoder.encode(
            formatSseEvent('error', {
              code: 'CHAT_ERROR',
              message,
            }),
          ),
        );
      } finally {
        await dbClient.close().catch(() => undefined);
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
