import type { LanguageModelV2StreamPart } from '@internal/ai-sdk-v5';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Memory } from '../../../index';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const stream = (chunks: LanguageModelV2StreamPart[]) => ({
  stream: simulateReadableStream({ chunks: [{ type: 'stream-start', warnings: [] }, ...chunks] }),
});
const textReply = () =>
  stream([
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'Done.' },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: 'stop', usage },
  ]);

describe('Tool approval survives memory recall (#32197)', () => {
  it.each([
    { observationalMemory: false, approved: true },
    { observationalMemory: true, approved: false },
    { observationalMemory: true, approved: true },
  ])(
    'keeps the decision with $observationalMemory OM and approved=$approved',
    async ({ observationalMemory, approved }) => {
      let modelCalls = 0;
      let executions = 0;
      const model = new MastraLanguageModelV2Mock({
        doStream: async () =>
          modelCalls++ === 0
            ? stream([
                {
                  type: 'tool-call',
                  toolCallId: 'call-1',
                  toolName: 'deleteItem',
                  input: JSON.stringify({ id: 'item-1' }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ])
            : textReply(),
      });
      const observerModel = new MastraLanguageModelV2Mock({ doStream: async () => textReply() });
      const deleteItem = createTool({
        id: 'deleteItem',
        description: 'Delete an item after user approval.',
        inputSchema: z.object({ id: z.string() }),
        requireApproval: true,
        execute: async ({ id }) => {
          executions++;
          return { deleted: id };
        },
      });
      const storage = new InMemoryStore();
      const memory = new Memory({
        storage,
        options: { observationalMemory: observationalMemory ? { model: observerModel, scope: 'thread' } : false },
      });
      const agent = new Agent({
        id: 'approval-agent',
        name: 'Approval agent',
        instructions: 'Delete the requested item.',
        model,
        tools: { deleteItem },
        memory,
      });
      const mastra = new Mastra({ agents: { agent }, storage, logger: false });
      try {
        const memoryOptions = { thread: 'approval-thread', resource: 'approval-resource' };
        const first = await agent.stream('Delete item-1', { memory: memoryOptions });
        await first.consumeStream();
        expect(executions).toBe(0);

        const resumed = await agent.resumeStream(
          { approved },
          { runId: first.runId, toolCallId: 'call-1', memory: memoryOptions },
        );
        await resumed.consumeStream();
        expect(executions).toBe(approved ? 1 : 0);

        const { messages } = await memory.recall({
          threadId: memoryOptions.thread,
          resourceId: memoryOptions.resource,
        });
        const invocations = messages.flatMap(message =>
          message.content.parts.flatMap(part => (part.type === 'tool-invocation' ? [part.toolInvocation] : [])),
        );
        expect(invocations).toHaveLength(1);
        expect(invocations[0]).toMatchObject({
          toolCallId: 'call-1',
          state: approved ? 'result' : 'output-denied',
          approval: { id: 'call-1', approved },
          ...(approved ? { result: { deleted: 'item-1' } } : {}),
        });
      } finally {
        await mastra.stopWorkers();
      }
    },
  );
});
