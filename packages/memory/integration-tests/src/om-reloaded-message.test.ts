import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai-v5/test';
import { expect, it } from 'vitest';
import { z } from 'zod';

const long = (text: string) => `${text} ${'lorem ipsum dolor '.repeat(400)}`;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const textParts = (text: string) => [
  { type: 'text-start' as const, id: 't' },
  { type: 'text-delta' as const, id: 't', delta: text },
  { type: 'text-end' as const, id: 't' },
];
const observations = '<observations>\n* The user asked a question.\n</observations>';

function setup() {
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
  return { thread, storage, observer, memory };
}
it('keeps one stored call and one prompt call after a second approval reloads history', async () => {
  const { thread, storage, memory, observer } = setup();
  const guarded = createTool({
    id: 'guarded',
    description: 'Needs approval',
    requireApproval: true,
    inputSchema: z.object({}),
    execute: async () => ({ ok: true }),
  });
  const lookup = createTool({
    id: 'lookup',
    description: 'Free lookup',
    inputSchema: z.object({}),
    execute: async () => ({ ok: true }),
  });
  const replies = [
    { text: 'first-call-marker', call: 'a1' },
    { text: 'B1', call: 'b1' },
    { text: long('B2'), call: 'f1' },
    { text: 'B3', call: 'b2' },
    { text: 'A2' },
    { text: long('B4'), call: 'f2' },
    { text: 'B5' },
    { text: 'C1' },
  ];
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const { text, call } = replies.shift()!;
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...textParts(text),
          ...(call
            ? [
                {
                  type: 'tool-call' as const,
                  toolName: call.startsWith('f') ? 'lookup' : 'guarded',
                  toolCallId: call,
                  input: '{}',
                },
              ]
            : []),
          { type: 'finish', finishReason: call ? 'tool-calls' : 'stop', usage },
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
  async function finish(stream: Awaited<ReturnType<typeof ask>>) {
    await stream.consumeStream();
    await memory.settled();
    return stream.runId;
  }
  try {
    const a = await finish(await ask('Question A'));
    const b = await finish(await ask('Question B'));
    await finish(await agent.approveToolCall({ runId: b, toolCallId: 'b1' }));
    await finish(await agent.approveToolCall({ runId: a, toolCallId: 'a1' }));
    await finish(await agent.approveToolCall({ runId: b, toolCallId: 'b2' }));
    const store = await storage.getStore('memory');
    const { messages } = await store!.listMessages({ threadId: thread, perPage: false });
    const rows = messages.filter(
      m =>
        m.content.toolInvocations?.some(t => t.toolCallId === 'a1') ||
        m.content.parts.some(p => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'a1'),
    );
    expect.soft(rows).toHaveLength(1);
    await finish(await ask('Question C'));
    const calls = model.doStreamCalls.at(-1)!.prompt.flatMap(m => (m.role === 'assistant' ? m.content : []));
    expect(calls.filter(p => p.type === 'tool-call' && p.toolCallId === 'a1')).toHaveLength(1);
    const observationsSent = [...observer.doStreamCalls, ...observer.doGenerateCalls];
    expect(observationsSent.filter(c => JSON.stringify(c.prompt).includes('first-call-marker'))).toHaveLength(1);
  } finally {
    await storage.close();
  }
});
