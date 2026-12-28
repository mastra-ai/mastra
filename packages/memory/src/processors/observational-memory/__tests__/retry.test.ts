import { APICallError } from '@internal/ai-sdk-v5';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertCompleteModelResponse,
  computeDelay,
  hasAbortInChain,
  isExhaustedAccountError,
  isTransientLLMError,
  OmIncompleteResponseError,
  OmModelCallTimeoutError,
  RETRY_CONFIG,
  withRetry,
} from '../retry';
import { openAiNoCredits, openAiRateLimit } from './provider-errors';

describe('isTransientLLMError', () => {
  it('matches undici "terminated" error messages', () => {
    expect(isTransientLLMError(new TypeError('terminated'))).toBe(true);
    expect(isTransientLLMError(new Error('TypeError: terminated'))).toBe(true);
  });

  it('matches undici UND_ERR_* error codes', () => {
    const err = Object.assign(new Error('something bad'), { code: 'UND_ERR_SOCKET' });
    expect(isTransientLLMError(err)).toBe(true);
  });

  it('matches common transport substrings', () => {
    expect(isTransientLLMError(new Error('fetch failed'))).toBe(true);
    expect(isTransientLLMError(new Error('ECONNRESET'))).toBe(true);
    expect(isTransientLLMError(new Error('socket hang up'))).toBe(true);
    expect(isTransientLLMError(new Error('connection closed'))).toBe(true);
    expect(isTransientLLMError(new Error('Request timeout'))).toBe(true);
    expect(isTransientLLMError(new Error('Connection terminated due to connection timeout'))).toBe(true);
  });

  it('matches retryable HTTP statuses', () => {
    expect(isTransientLLMError({ statusCode: 500 })).toBe(true);
    expect(isTransientLLMError({ statusCode: 502 })).toBe(true);
    expect(isTransientLLMError({ statusCode: 429 })).toBe(true);
    expect(isTransientLLMError({ statusCode: 408 })).toBe(true);
  });

  it('matches AI SDK-style isRetryable: true', () => {
    expect(isTransientLLMError({ isRetryable: true })).toBe(true);
  });

  it('matches OpenRouter-style mid-stream errors with a numeric code property', () => {
    // OpenRouter injects provider errors into the SSE stream as
    // { code: 502, message, metadata: { error_type: 'provider_unavailable' } }
    // and Mastra's getErrorFromUnknown copies those props onto the Error.
    const err = Object.assign(new Error('JSON error injected into SSE stream'), {
      code: 502,
      metadata: { error_type: 'provider_unavailable' },
    });
    expect(isTransientLLMError(err)).toBe(true);
    expect(isTransientLLMError({ code: 429, message: 'rate limited' })).toBe(true);
  });

  it('does NOT retry on non-retryable numeric code properties', () => {
    expect(isTransientLLMError({ code: 400, message: 'bad request' })).toBe(false);
    expect(isTransientLLMError({ code: 401, message: 'unauthorized' })).toBe(false);
  });

  it('walks the error.cause chain', () => {
    const cause = new TypeError('terminated');
    const wrapper = new Error('agent stream failed');
    (wrapper as any).cause = cause;
    expect(isTransientLLMError(wrapper)).toBe(true);
  });

  it('walks the error.error chain (some AI SDK wrappers)', () => {
    const inner = Object.assign(new Error('boom'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    const wrapper = new Error('wrapped');
    (wrapper as any).error = inner;
    expect(isTransientLLMError(wrapper)).toBe(true);
  });

  it('does NOT retry on AbortError', () => {
    const err = new Error('cancelled');
    (err as any).name = 'AbortError';
    expect(isTransientLLMError(err)).toBe(false);
  });

  it('does NOT retry on DOMException-style abort code', () => {
    expect(isTransientLLMError({ name: 'Error', code: 'ABORT_ERR' })).toBe(false);
  });

  it('does NOT retry on auth / validation / 4xx errors', () => {
    expect(isTransientLLMError({ statusCode: 401 })).toBe(false);
    expect(isTransientLLMError({ statusCode: 403 })).toBe(false);
    expect(isTransientLLMError({ statusCode: 400 })).toBe(false);
    expect(isTransientLLMError({ statusCode: 404 })).toBe(false);
    expect(isTransientLLMError({ statusCode: 422 })).toBe(false);
  });

  it('does NOT retry on plain errors with non-transport messages', () => {
    expect(isTransientLLMError(new Error('invalid api key'))).toBe(false);
    expect(isTransientLLMError(new Error('schema validation failed'))).toBe(false);
  });

  it('handles non-Error / non-object values without throwing', () => {
    expect(isTransientLLMError(undefined)).toBe(false);
    expect(isTransientLLMError(null)).toBe(false);
    expect(isTransientLLMError('terminated')).toBe(false);
    expect(isTransientLLMError(42)).toBe(false);
  });

  it('handles cycles in cause chains', () => {
    const a: any = new Error('a');
    const b: any = new Error('b');
    a.cause = b;
    b.cause = a;
    // Should not stack-overflow; both messages are non-transient.
    expect(isTransientLLMError(a)).toBe(false);
  });
});

describe('isExhaustedAccountError', () => {
  it('matches the error OpenAI sends for an account with no credits left', () => {
    expect(isExhaustedAccountError(openAiNoCredits())).toBe(true);
  });

  it('matches the quota code in the response body under a generic message', () => {
    const error = new APICallError({
      message: 'Too Many Requests',
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 429,
      responseBody: '{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}',
    });
    expect(isExhaustedAccountError(new Error('observer failed', { cause: { error } }))).toBe(true);
  });

  it('reads the quota code from the parsed body when the raw body is gone', () => {
    const error = new APICallError({
      message: 'Too Many Requests',
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 429,
      data: { error: { type: 'insufficient_quota', code: 'insufficient_quota' } },
    });
    expect(isExhaustedAccountError(error)).toBe(true);
  });

  it('finds the error beside an unrelated cause, and through a cyclic wrapper', () => {
    const sibling = Object.assign(new Error('observer failed', { cause: new Error('stream closed') }), {
      error: openAiNoCredits(),
    });
    expect(isExhaustedAccountError(sibling)).toBe(true);

    const cyclic: Record<string, unknown> = { message: 'wrapper' };
    cyclic.cause = cyclic;
    cyclic.error = { cause: openAiNoCredits() };
    expect(isExhaustedAccountError(cyclic)).toBe(true);

    const rateLimit = Object.assign(new Error('observer failed', { cause: new Error('stream closed') }), {
      error: openAiRateLimit(),
    });
    expect(isExhaustedAccountError(rateLimit)).toBe(false);
  });

  it('does not match an OpenAI rate limit', () => {
    expect(isExhaustedAccountError(openAiRateLimit())).toBe(false);
  });

  it.each([
    "This request would exceed your account's rate limit. Please try again later.",
    'Upstream provider rate limit reached. Try again shortly. Manage gateway keys, credits and budgets: https://projects.mastra.ai/',
    // Gemini's per-minute limit, which clears on its own.
    'You exceeded your current quota, please check your plan and billing details.\nQuota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20\nPlease retry in 45.06s.',
  ])('does not match the rate limit %s', message => {
    const error = new APICallError({ message, url: 'https://example.com', requestBodyValues: {}, statusCode: 429 });
    expect(isExhaustedAccountError(error)).toBe(false);
  });
});

describe('default retry schedule', () => {
  // Tyler review (#16454): lock the schedule so the stated "few-minute" budget
  // doesn't silently regress.

  const defaults = {
    maxRetries: 8,
    initialDelayMs: 1_000,
    backoffFactor: 2,
    maxDelayMs: 120_000,
  };

  it('has the expected default config', () => {
    expect(RETRY_CONFIG.maxRetries).toBe(defaults.maxRetries);
    expect(RETRY_CONFIG.initialDelayMs).toBe(defaults.initialDelayMs);
    expect(RETRY_CONFIG.backoffFactor).toBe(defaults.backoffFactor);
    expect(RETRY_CONFIG.maxDelayMs).toBe(defaults.maxDelayMs);
  });

  it('produces the expected pre-jitter schedule and total budget', () => {
    const originalJitter = RETRY_CONFIG.jitter;
    RETRY_CONFIG.jitter = 0;
    try {
      const expectedSchedule = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 120_000];
      const actualSchedule: number[] = [];
      for (let attempt = 0; attempt < RETRY_CONFIG.maxRetries; attempt++) {
        actualSchedule.push(computeDelay(attempt));
      }
      expect(actualSchedule).toEqual(expectedSchedule);

      // Final retry delay must hit the configured cap.
      expect(actualSchedule[actualSchedule.length - 1]).toBe(RETRY_CONFIG.maxDelayMs);

      // ~247s total — i.e. the "few-minute" budget actually reaches minutes-scale.
      const totalBudgetMs = actualSchedule.reduce((a, b) => a + b, 0);
      expect(totalBudgetMs).toBe(247_000);
      expect(totalBudgetMs).toBeGreaterThanOrEqual(3 * 60_000);
      expect(totalBudgetMs).toBeLessThanOrEqual(8 * 60_000);
    } finally {
      RETRY_CONFIG.jitter = originalJitter;
    }
  });
});

describe('withRetry', () => {
  const originalConfig = { ...RETRY_CONFIG };

  beforeEach(() => {
    // Shrink the schedule so tests are fast — but keep relative shape.
    RETRY_CONFIG.initialDelayMs = 1;
    RETRY_CONFIG.maxDelayMs = 4;
    RETRY_CONFIG.backoffFactor = 2;
    RETRY_CONFIG.jitter = 0;
    RETRY_CONFIG.maxRetries = 3;
  });

  afterEach(() => {
    Object.assign(RETRY_CONFIG, originalConfig);
  });

  it('returns the value on first success without retrying', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    await expect(withRetry(fn, { label: 'test' })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries on transient errors and eventually succeeds', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('terminated'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue('ok');

    await expect(withRetry(fn, { label: 'test' })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('gives up after maxRetries on persistent transient errors', async () => {
    const fn = vi.fn().mockRejectedValue(new TypeError('terminated'));

    await expect(withRetry(fn, { label: 'test' })).rejects.toThrow('terminated');
    // initial + maxRetries
    expect(fn).toHaveBeenCalledTimes(RETRY_CONFIG.maxRetries + 1);
  });

  it('rethrows non-transient errors immediately without retrying', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('invalid api key'));

    await expect(withRetry(fn, { label: 'test' })).rejects.toThrow('invalid api key');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rethrows an account with no credits left without retrying, though its status is 429', async () => {
    const fn = vi.fn().mockRejectedValue(openAiNoCredits());

    await expect(withRetry(fn, { label: 'test' })).rejects.toThrow('no credits remaining');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'no credits beside an unrelated cause', error: openAiNoCredits, expectedCalls: 1 },
    { name: 'a rate limit beside an unrelated cause', error: openAiRateLimit, expectedCalls: 4 },
  ])('makes $expectedCalls call(s) for $name', async ({ error, expectedCalls }) => {
    const wrapped = () =>
      Object.assign(new Error('observer failed', { cause: new Error('stream closed') }), { error: error() });
    const fn = vi.fn().mockImplementation(async () => {
      throw wrapped();
    });

    await expect(withRetry(fn, { label: 'test' })).rejects.toThrow('observer failed');
    expect(fn).toHaveBeenCalledTimes(expectedCalls);
  });

  it('rethrows AbortError immediately without retrying', async () => {
    const abortErr = new Error('cancelled');
    (abortErr as any).name = 'AbortError';
    const fn = vi.fn().mockRejectedValue(abortErr);

    await expect(withRetry(fn, { label: 'test' })).rejects.toBe(abortErr);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('throws when abortSignal is already aborted before the first attempt', async () => {
    const controller = new AbortController();
    controller.abort();
    const fn = vi.fn().mockResolvedValue('ok');

    await expect(withRetry(fn, { label: 'test', abortSignal: controller.signal })).rejects.toThrow(/aborted/);
    expect(fn).not.toHaveBeenCalled();
  });

  it('stops retrying once abortSignal fires mid-backoff', async () => {
    const controller = new AbortController();
    RETRY_CONFIG.initialDelayMs = 50;
    RETRY_CONFIG.maxDelayMs = 200;

    const fn = vi.fn().mockRejectedValue(new TypeError('terminated'));

    const promise = withRetry(fn, { label: 'test', abortSignal: controller.signal });
    // Let the first attempt fail, then abort during backoff.
    await new Promise(r => setTimeout(r, 10));
    controller.abort();

    await expect(promise).rejects.toThrow(/aborted/);
    // Exactly one attempt happened before we aborted the backoff wait.
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('assertCompleteModelResponse', () => {
  it.each(['other', 'unknown'])('throws a transient error for finishReason %s', finishReason => {
    let thrown: unknown;
    try {
      assertCompleteModelResponse({ finishReason, text: 'partial' }, 'OM observer');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OmIncompleteResponseError);
    expect(thrown).toMatchObject({ name: 'OmIncompleteResponseError', finishReason });
    expect(isTransientLLMError(thrown)).toBe(true);
  });

  it.each(['stop', 'length'])('returns the output for finishReason %s', finishReason => {
    const output = { finishReason, text: 'done' };
    expect(assertCompleteModelResponse(output, 'OM observer')).toBe(output);
  });
});

describe('withRetry idleTimeoutMs', () => {
  const original = { ...RETRY_CONFIG };
  beforeEach(() => {
    vi.useFakeTimers();
    RETRY_CONFIG.initialDelayMs = 1;
    RETRY_CONFIG.maxDelayMs = 1;
    RETRY_CONFIG.jitter = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.assign(RETRY_CONFIG, original);
  });

  const hang = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

  /** Settle-state probe that doesn't depend on the promise resolving. */
  const track = <T>(promise: Promise<T>) => {
    const state: { status: 'pending' | 'resolved' | 'rejected'; value?: T; error?: unknown } = { status: 'pending' };
    promise.then(
      value => Object.assign(state, { status: 'resolved', value }),
      error => Object.assign(state, { status: 'rejected', error }),
    );
    return state;
  };

  it('aborts a hung attempt and retries it', async () => {
    const signals: AbortSignal[] = [];
    const fn = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length === 1) return hang(signal);
      return 'ok';
    });
    const state = track(withRetry(fn, { label: 'observer', idleTimeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(1_010);
    expect(state).toEqual({ status: 'resolved', value: 'ok' });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[0]!.reason).toBeInstanceOf(OmModelCallTimeoutError);
  });

  it('never aborts an attempt that keeps reporting activity, however long it runs', async () => {
    const signals: AbortSignal[] = [];
    const fn = vi.fn(async (signal: AbortSignal, onActivity: () => void) => {
      signals.push(signal);
      // 50 chunks, 400ms apart: 20s total against a 1s idle limit.
      for (let chunk = 0; chunk < 50; chunk++) {
        await new Promise(resolve => setTimeout(resolve, 400));
        onActivity();
      }
      return 'long reply';
    });
    const state = track(withRetry(fn, { label: 'reflector', idleTimeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(20_100);
    expect(state).toEqual({ status: 'resolved', value: 'long reply' });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(signals[0]!.aborted).toBe(false);
  });

  it('aborts an attempt that goes silent after streaming for a while', async () => {
    const fn = vi.fn(async (signal: AbortSignal, onActivity: () => void) => {
      for (let chunk = 0; chunk < 5; chunk++) {
        await new Promise(resolve => setTimeout(resolve, 400));
        onActivity();
      }
      return hang(signal);
    });
    const state = track(withRetry(fn, { label: 'reflector', idleTimeoutMs: 1_000, maxRetries: 0 }));
    // 5 chunks over 2s, then silence: the idle limit fires 1s after the last chunk.
    await vi.advanceTimersByTimeAsync(2_990);
    expect(state.status).toBe('pending');
    await vi.advanceTimersByTimeAsync(20);
    expect(state.status).toBe('rejected');
    expect(state.error).toBeInstanceOf(OmModelCallTimeoutError);
    expect((state.error as Error).message).toBe('reflector call produced no output for 1000ms');
  });

  it('bounds a call that ignores its signal', async () => {
    const fn = vi.fn(() => new Promise<never>(() => {}));
    const state = track(withRetry(fn, { label: 'observer', idleTimeoutMs: 1_000, maxRetries: 1 }));
    await vi.advanceTimersByTimeAsync(2_100);
    expect(state.status).toBe('rejected');
    expect(state.error).toBeInstanceOf(OmModelCallTimeoutError);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not retry when the caller aborts', async () => {
    const controller = new AbortController();
    const fn = vi.fn((signal: AbortSignal) => hang(signal));
    const promise = withRetry(fn, { label: 'observer', idleTimeoutMs: 1_000, abortSignal: controller.signal });
    controller.abort(new Error('cancelled'));
    await expect(promise).rejects.toThrow('cancelled');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rejects with the caller abort right away when the call ignores its signal', async () => {
    const controller = new AbortController();
    const fn = vi.fn(() => new Promise<never>(() => {}));
    const state = track(withRetry(fn, { label: 'observer', idleTimeoutMs: 60_000, abortSignal: controller.signal }));
    controller.abort(new Error('cancelled'));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.status).toBe('rejected');
    expect((state.error as Error).message).toBe('cancelled');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('applies no timeout unless asked', async () => {
    const fn = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 30_000));
      return 'slow';
    });
    RETRY_CONFIG.modelCallIdleTimeoutMs = 1;
    const state = track(withRetry(fn, { label: 'append' }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state).toEqual({ status: 'resolved', value: 'slow' });
  });
});

it('finds aborts under error, cause, or both without treating other errors as aborts', () => {
  const abort = new DOMException('timeout', 'AbortError');
  expect(hasAbortInChain({ error: abort })).toBe(true);
  expect(hasAbortInChain({ error: { cause: abort } })).toBe(true);
  expect(hasAbortInChain({ cause: new Error('wrapper'), error: abort })).toBe(true);
  expect(hasAbortInChain({ cause: { error: abort } })).toBe(true);
  expect(hasAbortInChain({ details: abort })).toBe(false);
  expect(hasAbortInChain(new Error('schema validation failed'))).toBe(false);
});
