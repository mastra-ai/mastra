/**
 * Test suite for malformed JSON body handling
 *
 * Issue: https://github.com/mastra-ai/mastra/issues/12310
 *
 * Verifies that Fastify's built-in JSON parser correctly returns 400 for malformed JSON.
 */
import { createDefaultTestContext } from '@mastra/server-adapters-test-suite';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MastraServer } from '../index';

describe('Malformed JSON Body Handling', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();

    // Simple test endpoint
    app.post('/test', async request => {
      return { received: request.body };
    });

    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('Fastify built-in JSON parser behavior', () => {
    it('should return 400 for malformed JSON', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/test',
        headers: { 'Content-Type': 'application/json' },
        payload: '{"invalid": "json"', // Missing closing brace
      });

      expect(response.statusCode).toBe(400);
    });

    it('should return 200 for valid JSON', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/test',
        headers: { 'Content-Type': 'application/json' },
        payload: '{"valid": "json"}',
      });

      expect(response.statusCode).toBe(200);
    });

    it('should handle empty body gracefully', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/test',
        headers: { 'Content-Type': 'application/json' },
        payload: '',
      });

      // Fastify returns 400 for empty body with application/json
      expect(response.statusCode).toBeLessThan(500);
    });
  });
});

describe('Malformed JSON on Mastra routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const context = await createDefaultTestContext();
    app = Fastify();
    const adapter = new MastraServer({
      app,
      mastra: context.mastra,
      tools: context.tools,
      taskStore: context.taskStore,
    });
    await adapter.init();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (url: string) =>
    app.inject({ method: 'POST', url, headers: { 'Content-Type': 'application/json' }, payload: '{"jsonrpc":"2.0",' });

  it('answers malformed JSON on the A2A endpoint with a JSON-RPC parse error', async () => {
    const response = await post('/api/a2a/test-agent');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
  });

  it('returns 400 for malformed JSON on other routes', async () => {
    const response = await post('/api/agents/test-agent/generate');

    expect(response.statusCode).toBe(400);
  });
});
