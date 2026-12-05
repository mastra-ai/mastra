import { afterEach, describe, expect, it } from 'vitest';

import { throwApiError } from './client.js';

describe('throwApiError', () => {
  const original = process.env.MASTRA_API_TOKEN;

  afterEach(() => {
    if (original === undefined) delete process.env.MASTRA_API_TOKEN;
    else process.env.MASTRA_API_TOKEN = original;
  });

  it('reports a rejected MASTRA_API_TOKEN on 401 instead of an expired session', () => {
    process.env.MASTRA_API_TOKEN = 'revoked-token';
    expect(() => throwApiError('Failed to list environments', 401)).toThrow('MASTRA_API_TOKEN was rejected (401)');
  });

  it('reports an expired session on 401 without MASTRA_API_TOKEN', () => {
    delete process.env.MASTRA_API_TOKEN;
    expect(() => throwApiError('Failed to list environments', 401)).toThrow('Session expired. Run: mastra auth login');
  });
});
