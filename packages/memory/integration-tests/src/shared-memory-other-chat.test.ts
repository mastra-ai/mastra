import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { createScorer } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import type { MastraDBMessage } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { describe, expect, it, vi } from 'vitest';

function model(text: string, onRequest?: (prompt: unknown) => Promise<void>) {
  return new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      await onRequest?.(prompt);
      return {
        content: [{ type: 'text' as const, text }],
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      };
    },
    doStream: async ({ prompt }) => {
      await onRequest?.(prompt);
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: text },
          { type: 'text-end' as const, id: 't' },
          {
            type: 'finish' as const,
            finishReason: 'stop' as const,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]),
      };
    },
  });
}

for (const adapter of ['memory', 'libsql']) {
  describe.each(['stream', 'generate'] as const)(`shared history (${adapter}) %s`, api => {
    it.each(['before', 'later', 'parked tool', 'durable', 'processor', 'branch'])(
      'keeps another chat out of the response: %s',
      async scenario => {
        const storage = adapter === 'memory' ? new InMemoryStore() : new LibSQLStore({ id: 'db', url: ':memory:' });
        const resourceId = 'shared';
        const memory = new Memory({
          storage,
          options: {
            generateTitle: { model: model('Second chat') },
            workingMemory: {
              enabled: scenario !== 'processor',
              scope: 'resource',
              useStateSignals: true,
              template: 'Name:',
            },
            ...(scenario === 'branch'
              ? {}
              : {
                  observationalMemory: {
                    scope: 'resource' as const,
                    model: model('<observations>\n<thread id="A">\n* Earlier fact\n</thread>\n</observations>'),
                    observation: { messageTokens: 100000, manageWorkingMemory: false },
                  },
                }),
          },
        });
        const store = (await storage.getStore('memory'))!;
        const rows = async (threadId: string) =>
          (await store.listMessages({ threadId, resourceId, perPage: false })).messages;
        await memory.createThread({ threadId: 'A', resourceId });
        if (scenario !== 'processor')
          await memory.updateWorkingMemory({ threadId: 'A', resourceId, workingMemory: 'Name: Indigo' });
        const chat = { threadId: 'A', resourceId };
        if (scenario === 'later') {
          await memory.saveMessages({
            messages: [
              {
                ...chat,
                id: 'earlier',
                role: 'user',
                createdAt: new Date(Date.now() - 60000),
                content: { format: 2, parts: [{ type: 'text', text: 'Earlier fact' }] },
              },
            ],
          });
          expect((await (await memory.omEngine)!.observe({ ...chat, force: true })).observed).toBe(true);
        }
        const call = { toolCallId: 'lookup', toolName: 'lookup', args: {} };
        const reply: MastraDBMessage = {
          ...chat,
          id: 'reply',
          role: 'assistant',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'borrowed answer' }] },
        };
        if (scenario === 'parked tool')
          reply.content.parts.push({ type: 'tool-invocation', toolInvocation: { ...call, state: 'call' } });
        await memory.saveMessages({
          messages: [
            {
              ...chat,
              id: 'question',
              role: 'user',
              createdAt: new Date(reply.createdAt.getTime() - 1),
              content: { format: 2, parts: [{ type: 'text', text: 'borrowed question' }] },
            },
            reply,
          ],
        });
        const thread =
          scenario === 'branch'
            ? (await memory.branchThread({ threadId: 'A', branchPointMessageId: reply.id })).thread.id
            : 'B';
        if (thread === 'B') await memory.createThread({ threadId: thread, resourceId });
        let expected = structuredClone(await rows('A'));
        const prompts: string[] = [];
        const score = vi.fn(async () => 1);
        const agent = new Agent({
          id: 'agent',
          name: 'agent',
          instructions: 'Be brief',
          memory,
          scorers: {
            live: { scorer: createScorer({ id: 'live', description: 'Count replies' }).generateScore(score) },
          },
          inputProcessors:
            scenario === 'processor'
              ? [
                  {
                    id: 'reminder',
                    processInputStep: async ({ sendSignal }) => {
                      await sendSignal?.({ type: 'system-reminder', contents: 'Answer briefly.' });
                    },
                  },
                ]
              : [],
          model: model('current answer', async prompt => {
            prompts.push(JSON.stringify(prompt));
            if (scenario === 'parked tool') {
              // The second chat loaded the pending call. Commit its result while that model request is open.
              await memory.saveMessages({
                messages: [
                  {
                    ...reply,
                    content: {
                      format: 2,
                      parts: [
                        { type: 'text', text: 'borrowed answer' },
                        {
                          type: 'tool-invocation',
                          toolInvocation: { ...call, state: 'result', result: 'finished lookup' },
                        },
                      ],
                    },
                  },
                ],
              });
              expected = structuredClone(await rows('A'));
              expect(JSON.stringify(expected)).toContain('finished lookup');
            }
          }),
        });
        const runner = scenario === 'durable' ? createDurableAgent({ agent }) : agent;
        const mastra = new Mastra({ agents: { agent: runner }, storage, logger: false });
        const errors = vi.spyOn(mastra.getLogger(), 'error');
        const finished: unknown[] = [];
        const options = {
          memory: { thread, resource: resourceId },
          onFinish: ({ messages, text }: { messages?: unknown; text?: string }) => {
            finished.push({ messages, text });
          },
        };
        if (api === 'stream') {
          const output = await runner.stream('current question', options);
          for await (const _ of output.fullStream) {
            /* drain the response */
          }
        } else await runner.generate('current question', options);
        await memory.settled();
        expect(prompts[0]).toContain('borrowed answer');
        if (scenario === 'parked tool') expect(JSON.stringify(await rows('A'))).toContain('finished lookup');
        expect(await rows('A')).toEqual(expected);
        expect(JSON.stringify(await rows(thread))).toContain('current answer');
        await vi.waitFor(() => expect(finished).toHaveLength(1));
        expect(JSON.stringify(finished)).toContain('current answer');
        expect(JSON.stringify(finished)).not.toContain('borrowed answer');
        if (scenario === 'before' || scenario === 'later') {
          expect(errors.mock.calls.map(([message]) => message)).not.toContain('Error saving memory on finish');
          await vi.waitFor(async () => {
            expect((await store.getThreadById({ threadId: thread, resourceId }))?.title).toBe('Second chat');
            expect(score).toHaveBeenCalledTimes(1);
          });
        }
      },
    );
  });
}
