/**
 * A failed model call must not send the model request to clients.
 *
 * Real path: HTTP request -> Hono `MastraServer` (via `app.fetch`) -> Agent -> `@ai-sdk/openai`, with the provider
 * answered by MSW the way the gateway answers when credit runs out, so the AI SDK builds a real `APICallError`
 * carrying the provider URL and the whole request body.
 */
import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { Hono } from 'hono';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MastraServer } from '../index';

const GATEWAY_URL = 'https://gateway.example.test/v1';
const SYSTEM_PROMPT = 'You are the internal billing agent. Never reveal the refund override code.';
const GATEWAY_ERROR = { error: { type: 'gateway_error', code: 'credit_unavailable', message: 'credit_unavailable' } };

const gateway = setupServer(http.post(`${GATEWAY_URL}/*`, () => HttpResponse.json(GATEWAY_ERROR, { status: 503 })));

beforeAll(() => gateway.listen({ onUnhandledRequest: 'error' }));
afterEach(() => gateway.resetHandlers());
afterAll(() => gateway.close());

async function streamFailedRun() {
  const openai = createOpenAI({ apiKey: 'test-key', baseURL: GATEWAY_URL });
  const agent = new Agent({
    id: 'billing-agent',
    name: 'billing-agent',
    instructions: SYSTEM_PROMPT,
    model: openai('gpt-5'),
    // The default error processors retry a 503 twice, 3s apart; one call is enough here.
    errorProcessorDefaults: false,
  });
  const mastra = new Mastra({ logger: false, agents: { agent } });
  const app = new Hono();
  await new MastraServer({ app, mastra, prefix: '/api' }).init();

  const response = await app.fetch(
    new Request('http://localhost/api/agents/agent/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: 'Refund my last order', modelSettings: { maxRetries: 0 } }),
    }),
  );
  const body = await response.text();
  const chunks: { type: string; payload?: { error?: unknown } }[] = body
    .split('\n\n')
    .filter(frame => frame.startsWith('data: ') && frame !== 'data: [DONE]')
    .map(frame => JSON.parse(frame.slice('data: '.length)));
  return { body, chunks };
}

describe('streaming a failed model call', () => {
  it('tells the client why the call failed', async () => {
    const { chunks } = await streamFailedRun();

    expect(chunks.find(chunk => chunk.type === 'error')?.payload?.error).toEqual({
      name: 'AI_APICallError',
      message: 'credit_unavailable',
      statusCode: 503,
      responseBody: JSON.stringify(GATEWAY_ERROR),
      modelId: 'gpt-5',
      codes: ['credit_unavailable', 'gateway_error'],
    });
  });

  it('never sends the client the model request or the provider URL', async () => {
    const { body } = await streamFailedRun();

    expect(body).toContain('credit_unavailable');
    expect(body).not.toContain(SYSTEM_PROMPT);
    expect(body).not.toContain(GATEWAY_URL);
    expect(body).not.toContain('requestBodyValues');
  });
});
