/**
 * Background thread-title generation must be handed to the platform's `waitUntil` by the built-in
 * agent routes. Serverless runtimes freeze or cancel work once the response is sent, so a title
 * generated after the response is lost unless the server forwards it.
 *
 * Real path: HTTP request -> Hono `MastraServer` -> agent route -> Agent with memory, with model
 * responses served by aimock. Each case resolves `waitUntil` the way its runtime exposes it.
 */
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { Hono } from 'hono';
import type { ExecutionContext } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MastraServer } from '../index';

type Runtime = 'explicit option (Vercel)' | 'Cloudflare execution context' | 'Netlify context';

describe('agent routes hand background title generation to waitUntil', () => {
  const llm = new LLMock({ port: 0 });

  beforeAll(async () => {
    await llm.start();
  });

  afterEach(() => {
    llm.clearFixtures();
    llm.clearRequests();
  });

  afterAll(async () => {
    await llm.stop();
  });

  async function setup(runtime: Runtime) {
    // The title call finishes after the agent response, as it does in production.
    llm.on({ systemMessage: /title/i }, { content: 'Background Title' }, { chaos: { latencyMs: 300 } });
    llm.on({ endpoint: 'chat' }, { content: 'hi from aimock' });

    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage, options: { generateTitle: true } });
    const mastra = new Mastra({
      logger: false,
      storage,
      agents: {
        edge: new Agent({
          id: 'edge',
          name: 'edge',
          instructions: 'Be brief.',
          model: { id: 'openai/gpt-4o-mini', url: `${llm.url.replace(/\/+$/, '')}/v1`, apiKey: 'aimock-test-key' },
          memory,
        }),
      },
    });

    const pending: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => {
      pending.push(promise);
    };

    const app = new Hono();
    const adapter = new MastraServer({
      app,
      mastra,
      prefix: '/api',
      waitUntil: runtime === 'explicit option (Vercel)' ? waitUntil : undefined,
    });
    await adapter.init();

    const request = (path: string, body: unknown) => {
      const req = new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (runtime === 'Cloudflare execution context') {
        const executionCtx: ExecutionContext = { waitUntil, passThroughOnException: () => {}, props: {} };
        return app.fetch(req, {}, executionCtx);
      }
      if (runtime === 'Netlify context') return app.fetch(req, { context: { waitUntil } });
      return app.fetch(req);
    };

    return { request, pending, memory };
  }

  const routes: Array<{ name: string; call: (threadId: string) => [string, unknown] }> = [
    {
      name: 'generate',
      call: threadId => [
        '/api/agents/edge/generate',
        { messages: 'Plan a trip', memory: { thread: threadId, resource: 'user-1' } },
      ],
    },
    {
      name: 'stream',
      call: threadId => [
        '/api/agents/edge/stream',
        { messages: 'Plan a trip', memory: { thread: threadId, resource: 'user-1' } },
      ],
    },
  ];

  describe.each(['explicit option (Vercel)', 'Cloudflare execution context', 'Netlify context'] as const)(
    '%s',
    runtime => {
      it.each(routes)('$name', async ({ call }) => {
        const { request, pending, memory } = await setup(runtime);
        const threadId = `thread-${runtime}`;

        const response = await request(...call(threadId));
        expect(response.status, await response.clone().text()).toBe(200);
        await response.text();

        expect(pending.length).toBeGreaterThan(0);
        await Promise.all(pending);
        expect((await memory.getThreadById({ threadId }))?.title).toBe('Background Title');
      });
    },
  );

  it('the Responses API route forwards waitUntil', async () => {
    const { request, pending, memory } = await setup('Cloudflare execution context');
    await memory.saveThread({
      thread: { id: 'conv-1', resourceId: 'user-1', createdAt: new Date(), updatedAt: new Date() },
    });

    const response = await request('/api/v1/responses', {
      agent_id: 'edge',
      input: 'Plan a trip',
      conversation_id: 'conv-1',
    });
    expect(response.status, await response.clone().text()).toBe(200);

    expect(pending.length).toBeGreaterThan(0);
    await Promise.all(pending);
    expect((await memory.getThreadById({ threadId: 'conv-1' }))?.title).toBe('Background Title');
  });

  it('ignores a waitUntil or serverless value supplied in the request body', async () => {
    const { request, pending } = await setup('Netlify context');

    const response = await request('/api/agents/edge/generate', {
      messages: 'Plan a trip',
      memory: { thread: 'thread-body', resource: 'user-1' },
      waitUntil: 'not-a-function',
      serverless: { waitUntil: 'not-a-function' },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(pending.length).toBeGreaterThan(0);
    await Promise.all(pending);
  });
});
