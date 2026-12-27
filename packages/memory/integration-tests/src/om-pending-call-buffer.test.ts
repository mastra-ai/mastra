import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai-v5/test';
import { expect, it } from 'vitest';
import { z } from 'zod';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { resolve, promise };
}
const long = (text: string) => `${text} ${'lorem ipsum dolor '.repeat(400)}`;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const textParts = (text: string) => [
  { type: 'text-start' as const, id: 't' },
  { type: 'text-delta' as const, id: 't', delta: text },
  { type: 'text-end' as const, id: 't' },
];
const observations = '<observations>\n* The user asked a question.\n</observations>';

it.each(['during', 'after'])(
  'buffers a pending call %s execution without writing back the pending copy',
  async timing => {
    const thread = randomUUID();
    const storage = new LibSQLStore({ id: 'store', url: ':memory:' });
    const observer = new MockLanguageModelV2({
      doGenerate: async () => ({
        content: [{ type: 'text', text: observations }],
        finishReason: 'stop',
        usage,
        warnings: [],
      }),
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          ...textParts(observations),
          { type: 'finish', finishReason: 'stop', usage },
        ]),
      }),
    });
    const memory = new Memory({
      storage,
      options: {
        lastMessages: 50,
        observationalMemory: {
          model: observer,
          observation: { messageTokens: 20000, bufferTokens: 500, bufferActivation: 0.8 },
        },
      },
    });
    const running = deferred(),
      finish = deferred(),
      loaded = deferred(),
      proceed = deferred();
    const guarded = createTool({
      id: 'guarded',
      description: 'Needs approval',
      inputSchema: z.object({}),
      requireApproval: true,
      execute: async () => {
        running.resolve();
        await finish.promise;
        return { ok: true };
      },
    });
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up',
      inputSchema: z.object({}),
      execute: async () => {
        loaded.resolve();
        await proceed.promise;
        return { ok: true };
      },
    });
    const replies: { text?: string; call?: string }[] = [
      { text: 'pending-marker', call: 'c1' },
      ...(timing === 'during'
        ? [{ text: 'Answer B' }, { text: 'Answer A' }]
        : [{ call: 'f1' }, { text: 'Answer A' }, { text: long('Part'), call: 'f2' }, { text: 'Answer B' }]),
      { text: 'Answer C' },
    ];
    const hasResult: boolean[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        hasResult.push(
          prompt.some(m => m.role === 'tool' && m.content.some(p => p.type === 'tool-result' && p.toolCallId === 'c1')),
        );
        const reply = replies.shift();
        if (!reply) throw new Error('Unexpected model request');
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            ...(reply.text ? textParts(reply.text) : []),
            ...(reply.call
              ? [
                  {
                    type: 'tool-call' as const,
                    toolName: reply.call === 'c1' ? 'guarded' : 'lookup',
                    toolCallId: reply.call,
                    input: '{}',
                  },
                ]
              : []),
            { type: 'finish', finishReason: reply.call ? 'tool-calls' : 'stop', usage },
          ]),
        };
      },
    });
    const agent = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Help.',
      model,
      memory,
      tools: { guarded, lookup },
    });
    new Mastra({ agents: { agent }, storage, logger: false });
    const ask = (text: string) => agent.stream(text, { memory: { thread, resource: 'user' } });
    async function state() {
      const store = await storage.getStore('memory');
      const { messages } = await store!.listMessages({ threadId: thread, perPage: false });
      return messages.flatMap(m =>
        m.content.parts.flatMap(p =>
          p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'c1'
            ? [{ id: m.id, state: p.toolInvocation.state }]
            : [],
        ),
      );
    }
    try {
      const a = await ask('Question A');
      await a.consumeStream();
      const resumed = await agent.approveToolCall({ runId: a.runId, toolCallId: 'c1' });
      const done = resumed.consumeStream();
      await running.promise;
      const [call] = await state();
      const buffered = async () =>
        (await (await storage.getStore('memory'))!.getObservationalMemory(thread, 'user'))?.bufferedObservationChunks ??
        [];
      const copies = async () => (await buffered()).flatMap(chunk => chunk.messageIds).filter(id => id === call!.id);
      const b = await ask(timing === 'during' ? long('Question B') : 'Question B');
      const bDone = b.consumeStream();
      // Either let B buffer immediately, or hold B after it loads the pending copy until A saves the result.
      if (timing === 'during') {
        await bDone;
        await memory.settled();
        expect.soft(await copies()).toEqual([call!.id]);
      } else await loaded.promise;
      finish.resolve();
      await done;
      const expected = [{ id: call!.id, state: 'result' }];
      expect.soft(await state()).toEqual(expected);
      expect.soft(hasResult[2]).toBe(true);
      proceed.resolve();
      await bDone;
      await memory.settled();
      expect.soft(await state()).toEqual(expected);
      // Cross another buffer interval after settlement. The original ID must occur in exactly one chunk.
      await (await ask(long('Question C'))).consumeStream();
      await memory.settled();
      expect.soft(hasResult.at(-1)).toBe(true);
      expect(await copies()).toEqual([call!.id]);
      const observerCalls = [...observer.doStreamCalls, ...observer.doGenerateCalls];
      expect(observerCalls.length).toBeGreaterThan(1);
      expect(observerCalls.filter(c => JSON.stringify(c.prompt).includes('pending-marker'))).toHaveLength(1);
    } finally {
      finish.resolve();
      proceed.resolve();
      await memory.settled();
      await storage.close();
    }
  },
);
