import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai-v5/test';
import { z } from 'zod';

type Reply = { call: string } | { text: string; started?: () => void; wait?: Promise<void> };
export function setup(url: string | InMemoryStore | LibSQLStore | undefined, replies: Reply[], durable = false) {
  const storage = typeof url === 'string' ? new LibSQLStore({ id: 'store', url }) : (url ?? new InMemoryStore());
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected model request');
      if ('text' in reply) {
        reply.started?.();
        await reply.wait;
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...('call' in reply
            ? [{ type: 'tool-call' as const, toolCallId: reply.call, toolName: 'guarded', input: '{}' }]
            : [
                { type: 'text-start' as const, id: 't' },
                { type: 'text-delta' as const, id: 't', delta: reply.text },
                { type: 'text-end' as const, id: 't' },
              ]),
          {
            type: 'finish',
            finishReason: 'call' in reply ? 'tool-calls' : 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]),
      };
    },
  });
  const memory = new Memory({ storage, options: { lastMessages: 50, observationalMemory: { model } } });
  const guarded = createTool({
    id: 'guarded',
    description: 'Needs approval',
    inputSchema: z.object({}),
    requireApproval: true,
    execute: async () => ({ ok: true }),
  });
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'Help.',
    model,
    memory,
    tools: { guarded },
    durable: durable ? { executionEngine: 'default' } : undefined,
  });
  new Mastra({ agents: { agent }, storage, logger: false });
  async function ask(text: string) {
    const stream = await agent.stream(text, { memory: { thread: 'thread', resource: 'user' } });
    for await (const chunk of stream.fullStream) if (chunk.type === 'tool-call-approval') break;
    return stream.runId;
  }
  async function answer(runId: string, toolCallId: string, approve = true) {
    const opts = { runId, toolCallId };
    const stream = await (approve ? agent.approveToolCall(opts) : agent.declineToolCall(opts));
    let deltas = '';
    for await (const chunk of stream.fullStream) if (chunk.type === 'text-delta') deltas += chunk.payload.text;
    return { deltas, text: await stream.text };
  }
  async function stored() {
    const store = await storage.getStore('memory');
    const { messages } = await store!.listMessages({ threadId: 'thread', perPage: false });
    return messages
      .filter(m => m.role === 'assistant')
      .map(m =>
        m.content.parts
          .flatMap(p =>
            p.type === 'text'
              ? [p.text]
              : p.type === 'tool-invocation'
                ? [`${p.toolInvocation.toolCallId}:${p.toolInvocation.state}`]
                : [],
          )
          .join(' + '),
      )
      .sort();
  }
  return { agent, ask, answer, stored, storage };
}
