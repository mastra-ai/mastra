import { describe, expect, it } from 'vitest';

import { ProviderAuthRequiredError } from '../../auth/provider-auth-error.js';
import { parseError } from '../errors.js';

describe('parseError', () => {
  it('classifies a provider credential failure as auth without rewriting its message', () => {
    const parsed = parseError(new ProviderAuthRequiredError('Not logged in to Anthropic.'));

    expect(parsed.type).toBe('auth');
    expect(parsed.message).toBe('Not logged in to Anthropic.');
  });

  it('classifies a credential failure that reached the host as a flattened wire payload', () => {
    const parsed = parseError({ name: 'ProviderAuthRequiredError', message: 'Not logged in to Anthropic.' });

    expect(parsed.type).toBe('auth');
    expect(parsed.message).toBe('Not logged in to Anthropic.');
    expect(parsed.retryable).toBe(false);
  });

  it('preserves useful detail for network-style errors', () => {
    const error = new Error('fetch failed: socket hang up');

    const parsed = parseError(error);

    expect(parsed.type).toBe('network');
    expect(parsed.message).toBe('Network error while contacting the provider or gateway.');
    expect(parsed.detail).toBe('fetch failed: socket hang up');
  });

  it('prefers the cause message when available', () => {
    const error = new Error('fetch failed') as Error & { cause?: unknown };
    error.cause = new Error('self-signed certificate in certificate chain');

    const parsed = parseError(error);

    expect(parsed.type).toBe('network');
    expect(parsed.detail).toBe('self-signed certificate in certificate chain');
  });

  it('includes the request URL when available', () => {
    const error = Object.assign(new Error('authentication failed'), {
      requestUrl: 'https://server.mastra.ai/v1/messages',
    });

    const parsed = parseError(error);

    expect(parsed.type).toBe('auth');
    expect(parsed.requestUrl).toBe('https://server.mastra.ai/v1/messages');
  });

  it('includes the request URL for access denied errors', () => {
    const error = Object.assign(new Error('forbidden'), {
      status: 403,
      requestUrl: 'https://gateway-api.mastra.ai/v1/responses',
    });

    const parsed = parseError(error);

    expect(parsed.type).toBe('auth');
    expect(parsed.message).toBe('Access denied. You may not have permission to use this model.');
    expect(parsed.requestUrl).toBe('https://gateway-api.mastra.ai/v1/responses');
  });

  it('names the model, status and provider reason of an error a server sent in its public form', () => {
    // A server sends a provider failure without its URL or request; the model and the provider's facts remain.
    const parsed = parseError({
      name: 'AI_APICallError',
      message: 'Service Unavailable',
      isRetryable: true,
      statusCode: 503,
      modelId: 'claude-opus-4-5',
      codes: ['overloaded_error'],
      reason: 'Overloaded',
    });

    expect(parsed).toMatchObject({
      type: 'server_error',
      modelId: 'claude-opus-4-5',
      statusCode: 503,
      reason: 'Overloaded',
    });
    expect(parsed.requestUrl).toBeUndefined();
  });

  it('names the model a live provider error asked for', () => {
    const error = Object.assign(new Error('Bad Request'), {
      name: 'AI_APICallError',
      statusCode: 400,
      requestBodyValues: { model: 'gpt-5', input: [] },
      responseBody: '{"error":{"message":"Unsupported parameter: temperature","type":"invalid_request_error"}}',
    });

    expect(parseError(error)).toMatchObject({
      modelId: 'gpt-5',
      statusCode: 400,
      reason: 'Unsupported parameter: temperature',
    });
  });

  it('classifies an exhausted quota apart from a rate limit, without a retry delay', () => {
    const error = Object.assign(new Error('You exceeded your current quota, please check your plan and billing.'), {
      statusCode: 429,
    });

    const parsed = parseError(error);

    expect(parsed.type).toBe('quota');
    expect(parsed.retryable).toBe(false);
    expect(parsed.retryDelay).toBeUndefined();
  });

  it('classifies a context overflow named only in the provider body', () => {
    const error = Object.assign(new Error('Bad Request'), {
      statusCode: 400,
      responseBody: '{"error":{"code":"context_length_exceeded","message":"Input exceeds the context window."}}',
    });

    expect(parseError(error).type).toBe('context_length');
  });

  it.each([
    ['usage-limit wording under a numeric status 503', { status: 503 }, 'Your weekly limit has been reached'],
    ['auth wording under a provider outage', { statusCode: 503 }, 'Upstream authentication service unavailable'],
  ])('retries %s as a server error', (_label, status, message) => {
    const parsed = parseError(Object.assign(new Error(message), status));

    expect(parsed.type).toBe('server_error');
    expect(parsed.retryable).toBe(true);
  });

  it("surfaces the provider's wording for a Claude safety rejection", () => {
    const error = Object.assign(
      new Error(
        'Your request was rejected as a result of our safety system. Your prompt may contain text that is not allowed by our safety system.',
      ),
      { statusCode: 400, requestUrl: 'https://api.anthropic.com/v1/messages' },
    );

    const parsed = parseError(error);

    expect(parsed.type).toBe('content_filter');
    expect(parsed.message).toContain('safety system blocked this request');
    expect(parsed.detail).toContain('rejected as a result of our safety system');
    expect(parsed.requestUrl).toBe('https://api.anthropic.com/v1/messages');
  });

  it("keeps the provider's safety wording when the rejection has a generic cause", () => {
    const providerMessage = 'Your request was rejected as a result of our safety system.';
    const error = new Error(providerMessage, { cause: new Error('Bad Request') });

    const parsed = parseError(error);

    expect(parsed.type).toBe('content_filter');
    expect(parsed.detail).toBe(providerMessage);
  });
});
