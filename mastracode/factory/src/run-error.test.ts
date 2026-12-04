import { describe, expect, it } from 'vitest';

import { describeRunError } from './run-error';

const responsesServerErrorFrame = JSON.stringify({
  type: 'error',
  sequence_number: 1,
  error: { type: 'server_error', code: 'internal_error', message: 'An internal error occurred.' },
});

describe('describeRunError', () => {
  it.each([
    ['AI_APICallError', 'Request timed out.', 'Request timed out', ['continue']],
    [
      'AI_APICallError',
      'ThrottlingException',
      'Provider rate limit reached',
      ['continue', 'credentials', 'model', 'new_session'],
    ],
    ['Error', responsesServerErrorFrame, 'Model provider temporarily unavailable', ['continue', 'model']],
  ])('%s %s → %s, continued once the provider recovers', (name, message, title, recoveries) => {
    expect(describeRunError({ name, message })).toMatchObject({ title, recoveries });
  });

  it.each([
    ['AI_APICallError', 'You exceeded your request size limit', 'Model request failed', ['model']],
    [
      'AI_APICallError',
      'prompt is too long: 210345 tokens > 200000 maximum',
      'Conversation exceeds the model’s limit',
      ['model', 'new_session'],
    ],
    [
      'AI_APICallError',
      'No tool output found for function call call_abc123.',
      'Conversation history rejected',
      ['new_session'],
    ],
  ])('%s %s → %s, never offering to resend the same request', (name, message, title, recoveries) => {
    expect(describeRunError({ name, message })).toMatchObject({ title, recoveries });
  });

  it.each([
    ['Error', 'Incorrect API key provided.', 'Provider access failed'],
    ['AI_APICallError', 'Your weekly limit has been reached, try again later', 'Provider quota exhausted'],
  ])('%s %s → %s, quoting the provider and fixed with another credential or model', (name, message, title) => {
    const description = describeRunError({ name, message });
    expect(description).toMatchObject({ title, recoveries: ['credentials', 'model'] });
    expect(description.message).toContain(message);
  });

  it.each([
    ['the HTTP phrase', { name: 'AI_APICallError', message: 'Unauthorized', statusCode: 401 }],
    [
      'a gateway page',
      {
        name: 'AI_APICallError',
        message: 'Forbidden',
        statusCode: 403,
        responseBody: '<!DOCTYPE html><html><title>Attention Required!</title></html>',
      },
    ],
  ])('gives only the next step when the provider wrote nothing beyond %s', (_source, rejected) => {
    expect(describeRunError(rejected)).toEqual({
      title: 'Provider access failed',
      message: 'Review the credentials and model access configured for this session.',
      recoveries: ['credentials', 'model'],
    });
  });

  it('names the Mastra Gateway and offers to add credits when its credits run out', () => {
    const outOfCredits = {
      name: 'AI_APICallError',
      message: "You don't have inference credits left. Add credits at https://gateway.mastra.ai/",
      statusCode: 402,
    };
    expect(describeRunError(outOfCredits)).toMatchObject({
      title: 'Out of Mastra Gateway credits',
      recoveries: ['credits', 'continue', 'model'],
    });
  });

  it('recognizes the gateway by the host it called when its reply names no gateway', () => {
    const outOfCredits = {
      name: 'AI_APICallError',
      message: "You don't have inference credits left.",
      statusCode: 402,
      url: 'https://gateway-api.mastra.ai/v1/chat/completions',
      requestBodyValues: { model: 'anthropic/claude-opus-5-5' },
    };
    expect(describeRunError(outOfCredits)).toMatchObject({
      title: 'Out of Mastra Gateway credits',
      recoveries: ['credits', 'continue', 'model'],
    });
  });

  it('recognizes the gateway host on a provider error the run wrapped', () => {
    const wrapped = {
      name: 'Error',
      message: "You don't have inference credits left.",
      cause: {
        name: 'AI_APICallError',
        message: "You don't have inference credits left.",
        statusCode: 402,
        url: 'https://gateway-api.mastra.ai/v1/chat/completions',
      },
    };
    expect(describeRunError(wrapped)).toMatchObject({ title: 'Out of Mastra Gateway credits' });
  });

  it('keeps a look-alike host a provider quota error', () => {
    const outOfCredits = {
      name: 'AI_APICallError',
      message: "You don't have inference credits left.",
      statusCode: 402,
      url: 'https://gateway-api.mastra.ai.example.com/v1/chat/completions',
    };
    expect(describeRunError(outOfCredits)).toMatchObject({ title: 'Provider quota exhausted' });
  });

  it('quotes a plain-text body the provider sent instead of JSON', () => {
    const textBody = {
      name: 'AI_APICallError',
      message: 'Bad Request',
      statusCode: 400,
      responseBody: 'Invalid schema for function search.',
    };
    expect(describeRunError(textBody)).toEqual({
      title: 'Model request rejected',
      message: 'Invalid schema for function search.',
      recoveries: ['model'],
    });
  });

  it('offers the credential settings for a missing provider sign-in, matched on its wire name', () => {
    expect(describeRunError({ name: 'ProviderAuthRequiredError', message: 'Not logged in to Anthropic.' })).toEqual({
      title: 'Provider sign-in required',
      message: 'Not logged in to Anthropic.',
      recoveries: ['credentials', 'model'],
    });
  });

  it('quotes the provider when it refuses the model, and offers another model', () => {
    const codexPlanRefusal = {
      name: 'AI_APICallError',
      message: 'Bad Request',
      statusCode: 400,
      responseBody: JSON.stringify({
        detail: "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.",
      }),
    };
    expect(describeRunError(codexPlanRefusal)).toEqual({
      title: 'Model not available',
      message:
        "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account. Choose another model for this session.",
      recoveries: ['model'],
    });
  });

  it.each([
    ['model_rejected', "The 'gpt-5.4-mini' model is not supported when using Codex with a ChatGPT account: HTTP 400"],
    ['quota', 'You exceeded your current quota, please check your plan and billing details: HTTP 429'],
    ['gateway credits', 'Insufficient credits. Add more at https://gateway.mastra.ai'],
    ['auth', 'Incorrect API key provided: HTTP 401'],
    ['context_overflow', 'prompt is too long: 250000 tokens > 200000 maximum'],
    ['rate_limited', 'Rate limit reached for requests: HTTP 429'],
    ['unavailable', 'Service Unavailable: HTTP 503'],
  ])('points a %s memory model failure at Memory settings, not the session model', (_kind, reason) => {
    const { message, recoveries } = describeRunError({
      name: 'Error',
      message: `Observational memory observation run failed: ${reason}`,
    });
    expect(recoveries).toContain('memory_model');
    expect(recoveries).not.toContain('model');
    expect(message).toContain('Memory settings');
    expect(message).not.toMatch(/this session|choose another model|use another credential or model/i);
  });

  it('offers to continue, switch credential or model, or start a new session when the provider throttles the run', () => {
    expect(describeRunError({ name: 'AI_APICallError', message: 'ThrottlingException' })).toMatchObject({
      title: 'Provider rate limit reached',
      recoveries: ['continue', 'credentials', 'model', 'new_session'],
    });
  });

  it('offers a way past a provider rate limit beyond waiting for it to reset', () => {
    // The exact Anthropic 429 from the issue: the request would exceed the account's own allowance.
    const description = describeRunError({
      name: 'AI_APICallError',
      message: "This request would exceed your account's rate limit. Please try again later.",
      statusCode: 429,
      requestBodyValues: { model: 'claude-opus-4-5' },
    });

    expect(description).toMatchObject({
      title: 'Provider rate limit reached',
      recoveries: ['continue', 'credentials', 'model', 'new_session'],
    });
    // Waiting for the limit to reset stays on offer, alongside shrinking the request when the provider says it is the cause.
    expect(description.message).toMatch(/continue once it resets/i);
    expect(description.message).toMatch(/reduce the context/i);
    expect(description.message).toMatch(/start a new session/i);
    // The sentence alone doesn't prove permanence, so the copy must not call the request permanently too large.
    expect(description.message).not.toMatch(/permanent|oversized|too large/i);
  });

  it('keeps a rejected parameter terminal even when its name mentions a timeout', () => {
    const description = describeRunError({
      name: 'AI_APICallError',
      message: JSON.stringify({
        error: { type: 'invalid_request_error', message: 'Invalid value for parameter timeout.' },
      }),
    });
    expect(description).toEqual({
      title: 'Model request rejected',
      message: 'Invalid value for parameter timeout.',
      recoveries: ['model'],
    });
  });

  it('keeps a non-provider error neutral even when its reason differs from its message', () => {
    expect(
      describeRunError({ name: 'StorageError', message: 'Request failed', reason: 'Database connection refused' }),
    ).toEqual({ title: 'Run stopped', message: 'Database connection refused', recoveries: [] });
  });

  it('leaves an unrelated error unclassified', () => {
    expect(describeRunError({ name: 'Error', message: 'Something unexpected happened' })).toEqual({
      title: 'Run stopped',
      message: 'Something unexpected happened',
      recoveries: [],
    });
  });
});

describe('PROVIDER_AUTH_REQUIRED_ERROR', () => {
  it('matches the code SDK error name the contract copies', async () => {
    const sdk = await import('@mastra/code-sdk/auth/provider-auth-error');
    const contract = await import('@internal/factory-contract');
    expect(contract.PROVIDER_AUTH_REQUIRED_ERROR).toBe(sdk.PROVIDER_AUTH_REQUIRED_ERROR);
  });
});
