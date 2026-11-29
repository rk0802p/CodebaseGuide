import { describe, expect, expectTypeOf, it } from 'vitest';
import { AppError } from '../errors.js';
import {
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
  LlmError,
  type LlmErrorKind,
} from './types.js';

describe('LLM interface and LlmError', () => {
  it('enforces LlmClient.chat request and response types', () => {
    expectTypeOf<LlmClient['chat']>().parameter(0).toEqualTypeOf<LlmChatRequest>();
    expectTypeOf<ReturnType<LlmClient['chat']>>().toEqualTypeOf<Promise<LlmChatResponse>>();
  });

  it('constructs LlmError with stable code, kind, and retryability', () => {
    const retryableKinds: LlmErrorKind[] = ['rate_limit', 'server', 'timeout'];
    for (const kind of retryableKinds) {
      const err = new LlmError({
        kind,
        message: `failed with ${kind}`,
        provider: 'nvidia',
        model: 'test-model',
        statusCode: kind === 'rate_limit' ? 429 : 500,
        retryAfterMs: 1500,
      });
      expect(err).toBeInstanceOf(AppError);
      expect(err).toBeInstanceOf(LlmError);
      expect(err.code).toBe(`LLM_${kind.toUpperCase()}`);
      expect(err.isRetryable()).toBe(true);
      expect(err.retryAfterMs).toBe(1500);
    }

    const nonRetryableKinds: LlmErrorKind[] = ['auth', 'bad_request'];
    for (const kind of nonRetryableKinds) {
      const err = new LlmError({
        kind,
        message: `failed with ${kind}`,
        statusCode: kind === 'auth' ? 401 : 400,
      });
      expect(err.isRetryable()).toBe(false);
    }
  });
});
