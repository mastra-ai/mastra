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
import { InMemoryTaskStore } from '@mastra/server/a2a/store';
import { Hono } from 'hono';
import type { ExecutionContext } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MastraServer } from '../index';

type Runtime = 'explicit option (Vercel)' | 'Cloudflare execution context' | 'Netlify context' | 'plain Node';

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

    // The workflow builder route streams from the editor-owned builder agent; serve it the same agent.
    const builderAgent = mastra.getAgent('edge');
    vi.spyOn(mastra, 'getEditor').mockReturnValue({
      hasEnabledWorkflowBuilderConfig: () => true,
      resolveWorkflowBuilder: async () => ({ enabled: true, getAgent: () => builderAgent }),
    } as unknown as ReturnType<Mastra['getEditor']>);

    const pending: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => {
      pending.push(promise);
    };

    const app = new Hono();
    const adapter = new MastraServer({
      app,
      mastra,
      prefix: '/api',
      taskStore: new InMemoryTaskStore(),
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

  const a2aMessage = (contextId: string, method: 'message/send' | 'message/stream') => ({
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      message: {
        kind: 'message',
        role: 'user',
        messageId: `msg-${contextId}`,
        contextId,
        parts: [{ kind: 'text', text: 'Plan a trip' }],
      },
    },
  });

  // One case per handler file: agents.ts (generate, stream), responses.ts, a2a.ts (send, stream), workflow-builder.ts.
  const routes: Array<{
    name: string;
    call: (threadId: string) => [string, unknown];
    prepare?: (memory: MockMemory, threadId: string) => Promise<unknown>;
  }> = [
    {
      name: 'agents: generate',
      call: threadId => [
        '/api/agents/edge/generate',
        { messages: 'Plan a trip', memory: { thread: threadId, resource: 'user-1' } },
      ],
    },
    {
      name: 'agents: stream',
      call: threadId => [
        '/api/agents/edge/stream',
        { messages: 'Plan a trip', memory: { thread: threadId, resource: 'user-1' } },
      ],
    },
    {
      name: 'responses: create',
      prepare: (memory, threadId) =>
        memory.saveThread({
          thread: { id: threadId, resourceId: 'user-1', createdAt: new Date(), updatedAt: new Date() },
        }),
      call: threadId => ['/api/v1/responses', { agent_id: 'edge', input: 'Plan a trip', conversation_id: threadId }],
    },
    { name: 'a2a: message/send', call: threadId => ['/api/a2a/edge', a2aMessage(threadId, 'message/send')] },
    { name: 'a2a: message/stream', call: threadId => ['/api/a2a/edge', a2aMessage(threadId, 'message/stream')] },
    {
      name: 'workflow-builder: stream',
      call: threadId => [
        '/api/editor/workflow-builder/stream',
        { messages: 'Plan a trip', memory: { thread: threadId, resource: 'user-1' } },
      ],
    },
  ];

  async function waitForTitle(memory: MockMemory, threadId: string) {
    for (let i = 0; i < 50; i++) {
      const title = (await memory.getThreadById({ threadId }))?.title;
      if (title === 'Background Title') return title;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return (await memory.getThreadById({ threadId }))?.title;
  }

  describe.each(['explicit option (Vercel)', 'Cloudflare execution context', 'Netlify context'] as const)(
    '%s',
    runtime => {
      it.each(routes)('$name registers the title promise with waitUntil', async ({ call, prepare }) => {
        const { request, pending, memory } = await setup(runtime);
        const threadId = `thread-${runtime}`;
        await prepare?.(memory, threadId);

        const response = await request(...call(threadId));
        expect(response.status, await response.clone().text()).toBe(200);
        await response.text();

        expect(pending.length).toBeGreaterThan(0);
        await Promise.all(pending);
        expect((await memory.getThreadById({ threadId }))?.title).toBe('Background Title');
      });
    },
  );

  describe('plain Node (no waitUntil)', () => {
    it.each(routes)('$name responds and still generates the title in the background', async ({ call, prepare }) => {
      const { request, pending, memory } = await setup('plain Node');
      const threadId = 'thread-node';
      await prepare?.(memory, threadId);

      const response = await request(...call(threadId));
      expect(response.status, await response.clone().text()).toBe(200);
      await response.text();

      expect(pending).toHaveLength(0);
      expect(await waitForTitle(memory, threadId)).toBe('Background Title');
    });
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
