import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { captureOutcomeEvents } from '../../../core/src/loop/test-utils/aimock/outcome-test-utils';
import { Memory } from '../index';
import { recallTool } from './om-tools';

const cases = ['3f1c7a0e-0000-4abc-9def-12345678ZZZZ', 'dfc9249f1c50b36f', 'null', 'foreign', 'other-thread'].flatMap(
  cursor => [{ cursor }, { cursor, partIndex: 0 }],
);

describe.each(['plain', 'durable'])('%s recall cursor errors', engine => {
  it.each([true, false])(
    'guides the next model step without disclosing message ownership (search: %s)',
    async searchEnabled => {
      const storage = new InMemoryStore();
      const memory = new Memory({ storage, options: { generateTitle: false } });
      for (const id of ['foreign', 'other-thread']) {
        const resourceId = id === 'foreign' ? 'another' : 'current';
        await memory.createThread({ threadId: id, resourceId, title: 'Other chat' });
        await memory.saveMessages({
          messages: [
            {
              id,
              resourceId,
              threadId: id,
              role: 'user',
              createdAt: new Date(),
              content: { format: 2, parts: [{ type: 'text', text: 'other chat' }] },
            },
          ],
        });
      }
      const errors: unknown[] = [];
      let calls = 0;
      const model = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          const first = calls++ === 0;
          for (const msg of prompt)
            if (msg.role === 'tool')
              for (const part of msg.content) if (part.type === 'tool-result') errors.push(part.output);
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              ...(first
                ? cases.map((input, i) => ({
                    type: 'tool-call' as const,
                    toolName: 'recall',
                    toolCallId: `call-${i}`,
                    input: JSON.stringify(input),
                  }))
                : [
                    { type: 'text-start' as const, id: 'answer' },
                    { type: 'text-delta' as const, id: 'answer', delta: 'Recovered' },
                    { type: 'text-end' as const, id: 'answer' },
                  ]),
              {
                type: 'finish',
                finishReason: first ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]),
          };
        },
      });
      const agent = new Agent({
        id: 'reader',
        name: 'reader',
        instructions: 'Read the history.',
        model,
        memory,
        tools: { recall: recallTool(undefined, { searchEnabled }) },
      });
      const running = engine === 'durable' ? createDurableAgent({ agent }) : agent;
      const { observability, ended } = captureOutcomeEvents();
      const mastra = new Mastra({ agents: { agent: running }, storage, logger: false, observability });
      try {
        const result = await running.stream('Find the earlier answer.', {
          memory: { thread: 'here', resource: 'current' },
        });
        const chunks = [];
        for await (const chunk of result.fullStream) chunks.push(chunk.type);
        expect(chunks.filter(type => type === 'tool-error')).toHaveLength(cases.length);
        expect(chunks.at(-1)).toBe('finish');
        expect(calls).toBe(2);
        await vi.waitFor(() => expect(ended()).toContainEqual(expect.objectContaining({ outcome: 'success' })));
        const guidance = `Copy a message ID from recall output or a group's range. A group ID is not a message ID.${searchEnabled ? ' Use mode="observations" for groups.' : ''} Omit cursor to read from the start.`;
        expect(errors).toEqual(
          cases.map(({ cursor }) => ({
            type: 'error-text',
            value: `Could not resolve cursor message: ${cursor}. ${guidance}`,
          })),
        );
      } finally {
        await mastra.stopWorkers();
      }
    },
  );
});
