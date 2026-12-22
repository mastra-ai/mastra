/**
 * Regression for #32665: when the runtime blocks a signal, the signal, send-message and both
 * queue routes answer 409 over HTTP with `{ accepted: false, reason, runId }` instead of 200.
 */
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { MastraServer } from '../index';

const ROUTES = [
  { path: 'signals', method: 'sendSignal', body: { signal: { type: 'user-message', contents: 'hi' } } },
  { path: 'send-message', method: 'sendMessage', body: { message: { contents: 'hi' } } },
  { path: 'queue-message', method: 'queueMessage', body: { message: { contents: 'hi' } } },
  { path: 'queue-signal', method: 'queueSignal', body: { signal: { type: 'user-message', contents: 'hi' } } },
] as const;

async function setup() {
  const agent = new Agent({ id: 'agent', name: 'agent', instructions: 'x', model: 'openai/gpt-4o-mini' });
  const blocked = () => ({
    accepted: Promise.resolve({ action: 'blocked', reason: 'thread-blocked', runId: 'run-owner' }),
  });
  for (const { method } of ROUTES) vi.spyOn(agent as any, method).mockImplementation(blocked);
  const mastra = new Mastra({ logger: false, storage: new InMemoryStore(), agents: { agent } });
  const app = new Hono();
  await new MastraServer({ app, mastra, prefix: '/api' }).init();
  return app;
}

describe('blocked signals over HTTP (#32665)', () => {
  it.each(ROUTES)('POST /agents/:agentId/$path answers 409 with the reason and blocking run', async route => {
    const app = await setup();
    const res = await app.fetch(
      new Request(`http://localhost/api/agents/agent/${route.path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...route.body, runId: 'run-1' }),
      }),
    );
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toContain('application/json');
    await expect(res.json()).resolves.toMatchObject({ accepted: false, reason: 'thread-blocked', runId: 'run-owner' });
  });
});
