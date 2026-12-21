import { randomUUID } from 'node:crypto';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { expect, it } from 'vitest';
import { chatRoute } from '../chat-route';

// https://github.com/mastra-ai/mastra/issues/33450
it('a durable run keeps going and saves its answer after the chatRoute client disconnects', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  let sentFirstDelta!: () => void;
  const firstDelta = new Promise<void>(resolve => (sentFirstDelta = resolve));
  const model = new MockLanguageModelV2({
    doStream: async () => ({
      stream: new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'text-start', id: 't' });
          controller.enqueue({ type: 'text-delta', id: 't', delta: 'Hello ' });
          sentFirstDelta();
          await gate;
          controller.enqueue({ type: 'text-delta', id: 't', delta: 'world' });
          controller.enqueue({ type: 'text-end', id: 't' });
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
          });
          controller.close();
        },
      }),
      rawCall: { rawPrompt: [], rawSettings: {} },
    }),
  });
  const storage = new LibSQLStore({ id: randomUUID(), url: ':memory:' });
  const memory = new Memory({ storage, options: { lastMessages: 10, semanticRecall: false, generateTitle: false } });
  const agent = createDurableAgent({
    agent: new Agent({ id: 'durable-chat', name: 'Durable', instructions: 'x', memory, model: model as any }),
  });
  const mastra = new Mastra({ agents: { 'durable-chat': agent }, storage, logger: false });
  const thread = randomUUID();
  const resource = randomUUID();
  const body = {
    messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    memory: { thread, resource },
  };
  const controller = new AbortController();
  try {
    const route = chatRoute({ path: '/chat/:agentId' });
    const store = new Map<string, any>([['mastra', mastra]]);
    const response: Response = await (route as any).handler({
      req: {
        raw: new Request('http://localhost/chat/durable-chat', {
          method: 'POST',
          body: JSON.stringify(body),
          signal: controller.signal,
        }),
        json: () => Promise.resolve(structuredClone(body)),
        param: (name: string) => (name === 'agentId' ? 'durable-chat' : undefined),
        query: () => undefined,
      },
      get: (key: string) => store.get(key),
    });
    const reader = response.body!.getReader();
    void reader.read();
    await firstDelta;
    controller.abort();
    await reader.cancel().catch(() => {});
    release();

    const answer = async () => {
      const { messages } = await memory.recall({ threadId: thread, resourceId: resource });
      return messages
        .filter(m => m.role === 'assistant')
        .flatMap(m => m.content.parts ?? [])
        .filter((p: any) => p.type === 'text')
        .map((p: any) => p.text)
        .join('');
    };
    await expect.poll(answer, { timeout: 5000 }).toBe('Hello world');
  } finally {
    release();
    await mastra.shutdown();
    await storage.close();
  }
});
