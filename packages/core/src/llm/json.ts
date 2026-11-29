import type { z } from 'zod';
import { AppError } from '../errors.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from './types.js';

/**
 * Thrown when LLM output cannot be parsed or validated against the target zod schema
 * even after a repair retry.
 */
export class InvalidLlmOutputError extends AppError {
  public readonly rawOutput: string;
  public readonly validationError: string;

  public constructor(rawOutput: string, validationError: string) {
    super('INVALID_LLM_OUTPUT', `LLM output failed JSON validation: ${validationError}`);
    this.rawOutput = rawOutput;
    this.validationError = validationError;
  }
}

/**
 * Extracts a JSON object or array from raw LLM text, tolerating markdown fences
 * and surrounding prose.
 *
 * @param text - Raw model response text.
 * @returns Substring containing the extracted JSON block.
 */
export function extractJsonBlock(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;

  const firstObj = candidate.indexOf('{');
  const firstArr = candidate.indexOf('[');
  let start = -1;
  let openChar = '{';
  let closeChar = '}';

  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    start = firstObj;
    openChar = '{';
    closeChar = '}';
  } else if (firstArr !== -1) {
    start = firstArr;
    openChar = '[';
    closeChar = ']';
  }

  if (start === -1) {
    return candidate;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === openChar) depth += 1;
    if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }

  return candidate.slice(start);
}

export interface ChatJsonResult<T> {
  readonly data: T;
  readonly response: LlmChatResponse;
  readonly repaired: boolean;
}

/**
 * Requests structured JSON from an `LlmClient` and validates it against `schema`.
 * On parse or schema failure, performs one repair retry including the validation error.
 *
 * @param client - `LlmClient` to invoke.
 * @param schema - Zod schema validating the parsed JSON.
 * @param request - Chat completion parameters (`json` is forced to `true`).
 * @returns Validated data, underlying `LlmChatResponse`, and whether repair retry was used.
 * @throws {InvalidLlmOutputError} When both the initial attempt and repair retry fail.
 */
export async function chatJson<T>(
  client: LlmClient,
  schema: z.ZodType<T>,
  request: Omit<LlmChatRequest, 'json'>,
): Promise<ChatJsonResult<T>> {
  const firstReq: LlmChatRequest = { ...request, json: true };
  const firstRes = await client.chat(firstReq);
  const firstAttempt = parseAndValidate(firstRes.text, schema);
  if (firstAttempt.ok) {
    return { data: firstAttempt.data, response: firstRes, repaired: false };
  }

  const repairReq: LlmChatRequest = {
    ...firstReq,
    messages: [
      ...request.messages,
      { role: 'assistant', content: firstRes.text },
      {
        role: 'user',
        content: `Your previous response failed JSON validation with error:\n${firstAttempt.error}\n\nReturn ONLY valid JSON matching the required schema.`,
      },
    ],
  };

  const secondRes = await client.chat(repairReq);
  const secondAttempt = parseAndValidate(secondRes.text, schema);
  if (secondAttempt.ok) {
    return { data: secondAttempt.data, response: secondRes, repaired: true };
  }

  throw new InvalidLlmOutputError(secondRes.text, secondAttempt.error);
}

function parseAndValidate<T>(
  rawText: string,
  schema: z.ZodType<T>,
): { ok: true; data: T } | { ok: false; error: string } {
  const jsonText = extractJsonBlock(rawText);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      ok: false,
      error: validated.error.issues
        .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
        .join('; '),
    };
  }
  return { ok: true, data: validated.data };
}
