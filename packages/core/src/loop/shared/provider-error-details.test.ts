import { APICallError } from '@internal/ai-sdk-v5';
import { describe, expect, it } from 'vitest';
import { summarizeProviderErrorForLog } from '../../error/provider-error';

import { MAX_PERSISTED_RESPONSE_BODY_LENGTH, describeProviderError } from './provider-error-details';

function apiError(options: Partial<ConstructorParameters<typeof APICallError>[0]> = {}) {
  return new APICallError({
    message: 'Bad Gateway',
    url: 'https://example.test/v1/chat/completions',
    requestBodyValues: { messages: ['private prompt'] },
    ...options,
  });
}

describe('summarizeProviderErrorForLog', () => {
  it('logs bounded provider diagnostics, not request or response data', () => {
    expect(
      summarizeProviderErrorForLog(
        apiError({
          statusCode: 429,
          responseBody: JSON.stringify({
            error: { code: 'insufficient_quota', message: 'No credits.\r\nTry later.\u2028Contact support.' },
          }),
          responseHeaders: { 'set-cookie': 'private cookie', 'x-request-id': 'req_1' },
        }),
      ),
    ).toEqual({
      summary: 'HTTP 429 insufficient_quota',
      reason: 'No credits. Try later. Contact support.',
      requestId: 'req_1',
    });
  });

  it('uses structured SDK data and limits long explanations without losing context', () => {
    const result = summarizeProviderErrorForLog(
      apiError({
        statusCode: 429,
        data: { error: { type: 'quota_error', message: 'x'.repeat(1500) } },
        responseHeaders: { 'x-request-id': 'req_1' },
      }),
    );
    expect(result).toEqual({ summary: 'HTTP 429 quota_error', reason: `${'x'.repeat(999)}…`, requestId: 'req_1' });
  });

  it('uses the SDK message when HTTP details are absent', () => {
    expect(summarizeProviderErrorForLog(apiError())).toEqual({
      summary: 'Model API request failed',
      reason: 'Bad Gateway',
    });
  });

  it.each(['<html>body-marker\nsecond line</html>', 'body-marker\nsecond line', '{"unknown":"body-marker"}'])(
    'never uses an unrecognized body as an explanation (%s)',
    body => {
      expect(summarizeProviderErrorForLog(apiError({ statusCode: 502, responseBody: body }))).toMatchObject({
        summary: 'HTTP 502',
        reason: 'Bad Gateway',
      });
      expect(
        summarizeProviderErrorForLog(apiError({ statusCode: 502, responseBody: body, message: body })),
      ).toMatchObject({ summary: 'HTTP 502', reason: 'Model API request failed' });
    },
  );
});

function providerError(responseBody: string, requestId = 'req_123') {
  return Object.assign(new Error('Bad Request'), {
    statusCode: 400,
    responseBody,
    responseHeaders: { 'request-id': requestId },
  });
}

describe('describeProviderError', () => {
  it('reads the explanation from a JSON body longer than the persisted cap', () => {
    const body = JSON.stringify({
      metadata: 'x'.repeat(MAX_PERSISTED_RESPONSE_BODY_LENGTH),
      error: { type: 'invalid_request_error', message: 'prompt is too long' },
    });

    expect(describeProviderError('Bad Request', providerError(body), 1000)).toBe(
      'Bad Request (HTTP 400): prompt is too long (request id req_123)',
    );
  });

  it('keeps the request id when a long explanation is shortened', () => {
    const body = JSON.stringify({ error: { message: 'y'.repeat(5000) } });

    const text = describeProviderError('Bad Request', providerError(body), 1000)!;

    expect(text).toHaveLength(1000);
    expect(text.startsWith('Bad Request (HTTP 400): yyy')).toBe(true);
    expect(text.endsWith('… (request id req_123)')).toBe(true);
  });

  it('reads a FastAPI-style top-level detail (ChatGPT Codex backend)', () => {
    const body = JSON.stringify({ detail: 'Unsupported model: gpt-5.5' });

    expect(describeProviderError('Bad Request', providerError(body), 1000)).toBe(
      'Bad Request (HTTP 400): Unsupported model: gpt-5.5 (request id req_123)',
    );
  });

  it('returns undefined for errors without HTTP details', () => {
    expect(describeProviderError('boom', new Error('boom'), 1000)).toBeUndefined();
  });
});
