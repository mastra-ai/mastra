import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const calls = (row: MastraDBMessage) =>
  row.content.parts.flatMap(p => (p.type === 'tool-invocation' ? [p.toolInvocation] : []));
const cases = [
  { delivery: 'with user', signals: true, om: false },
  { delivery: 'with user', signals: true, om: true },
  { delivery: 'alone', signals: false, om: true },
  { delivery: 'alone', signals: true, om: true },
  { delivery: 'window', signals: false, om: false },
  { delivery: 'late', signals: true, om: false },
  { delivery: 'late', signals: false, om: true },
  { delivery: 'finished', signals: true, om: true },
  { delivery: 'foreign', signals: false, om: true },
  { delivery: 'beyond limit', signals: false, om: false },
  { delivery: 'unknown', signals: false, om: true },
];

describe.each(['memory', 'libsql'])('client outcomes (%s)', adapter => {
  describe.each(['plain', 'durable'])('%s', engine => {
    it.each(cases)('$delivery, signals=$signals, OM=$om', async ({ delivery, signals, om }) => {
      const storage = adapter === 'memory' ? new InMemoryStore() : new LibSQLStore({ id: 'db', url: ':memory:' });
      const prompts: string[] = [];
      let atContinuation: MastraDBMessage[] = [];
      const model = new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          const step = prompts.length;
          if (step === 2 && engine === 'durable' && om && delivery === 'alone') atContinuation = await replies();
          prompts.push(JSON.stringify(prompt));
          const text = step === 1 ? 'Original reply' : 'Done';
          const tool = step === 0 ? (signals ? 'setWorkingMemory' : 'updateWorkingMemory') : 'card';
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start' as const, warnings: [] },
              ...(step === 0
                ? []
                : [
                    { type: 'text-start' as const, id: 'text' },
                    { type: 'text-delta' as const, id: 'text', delta: text },
                    { type: 'text-end' as const, id: 'text' },
                  ]),
              ...(step > 1
                ? []
                : [
                    {
                      type: 'tool-call' as const,
                      toolCallId: step === 0 ? 'server' : 'client',
                      toolName: tool,
                      input: '{"topic":"orders"}',
                    },
                  ]),
              {
                type: 'finish' as const,
                finishReason: step < 2 ? ('tool-calls' as const) : ('stop' as const),
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]),
          };
        },
      });
      const schema = z.object({ topic: z.string() });
      const memory = new Memory({
        storage,
        options: {
          lastMessages: delivery === 'window' ? 1 : 20,
          observationalMemory: om ? { model } : false,
          workingMemory: { enabled: true, scope: 'thread', schema, agentManaged: true, useStateSignals: signals },
        },
      });
      const agent = new Agent({ id: 'test', name: 'test', instructions: 'Answer.', memory, model });
      const durable = engine === 'durable' ? createDurableAgent({ agent }) : undefined;
      new Mastra({ agents: { agent: durable ?? agent }, storage, logger: false });
      const options = {
        memory: { thread: 'thread', resource: 'resource' },
        clientTools: { card: { id: 'card', description: 'Show a card', inputSchema: schema } },
      };
      const send = async (input: string | MastraDBMessage[]) => {
        const output = durable ? (await durable.stream(input, options)).output : await agent.stream(input, options);
        await output.consumeStream();
        await memory.settled();
      };
      const store = (await storage.getStore('memory'))!;
      const replies = async () =>
        (await store.listMessages({ threadId: 'thread', perPage: false })).messages.filter(
          row => row.role === 'assistant',
        );
      await send('First question');
      const rows = await replies();
      const first = rows[0]!;
      const server = rows.flatMap(calls).find(call => call.toolCallId === 'server');
      expect(rows.flatMap(calls)).toContainEqual(expect.objectContaining({ toolCallId: 'client', state: 'call' }));
      if (signals) expect(rows.length).toBeGreaterThan(1);
      if (delivery === 'late' || delivery === 'window') await send('One more thing');
      const fresh = ['late', 'unknown', 'finished', 'foreign', 'beyond limit'].includes(delivery);
      const echo: MastraDBMessage = {
        ...first,
        id: fresh ? 'fresh' : first.id,
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            ...(!fresh && server
              ? [{ type: 'tool-invocation' as const, toolInvocation: { ...server, result: 'stale answer' } }]
              : []),
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: delivery === 'unknown' ? 'external' : 'client',
                toolName: 'card',
                state: 'result',
                args: { topic: 'orders' },
                result: 'card shown',
              },
            },
            ...(!fresh
              ? [
                  {
                    type: 'tool-invocation' as const,
                    toolInvocation: {
                      toolCallId: 'ghost',
                      toolName: 'card',
                      state: 'result' as const,
                      args: {},
                      result: 'made up',
                    },
                  },
                ]
              : []),
          ],
        },
      };
      const next: MastraDBMessage = {
        ...first,
        id: 'next',
        role: 'user',
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: 'text', text: 'Next question' }] },
      };
      const index = prompts.length;
      if (delivery === 'beyond limit') {
        await store.saveMessages({ messages: Array.from({ length: 130 }, (_, i) => ({ ...next, id: `later-${i}` })) });
        await send([echo]);
        expect(prompts[index]).toContain('card shown');
        expect(
          (await replies())
            .flatMap(calls)
            .filter(call => call.toolCallId === 'client')
            .map(call => call.state),
        ).toEqual(['call', 'result']);
        return;
      }
      if (delivery === 'finished' || delivery === 'foreign') {
        if (delivery === 'foreign') {
          await store.saveThread({
            thread: {
              title: 'Other',
              id: 'different',
              resourceId: 'resource',
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          });
          await store.saveMessages({ messages: [{ ...first, id: echo.id, threadId: 'different' }] });
        } else {
          const part = echo.content.parts[0]!;
          if (part.type !== 'tool-invocation') throw new Error('missing client call');
          part.toolInvocation.toolCallId = 'server';
        }
        await send([echo]);
        expect(JSON.stringify(prompts.slice(index))).not.toContain('card shown');
        expect(JSON.stringify(await replies())).not.toContain('card shown');
        expect((await replies()).flatMap(calls).find(call => call.toolCallId === 'server')).toEqual(server);
        return;
      }
      await send(delivery === 'with user' ? [echo, next] : [echo]);
      expect(prompts[index]).toContain('card shown');
      if (engine === 'durable' && om && delivery === 'alone') {
        // A crash during the continuation must not lose the reply or the client's answer.
        expect(JSON.stringify(atContinuation)).toContain('Original reply');
        expect(atContinuation.flatMap(calls).find(call => call.toolCallId === 'server')).toEqual(server);
        expect(atContinuation.flatMap(calls)).toContainEqual(
          expect.objectContaining({ toolCallId: 'client', result: 'card shown' }),
        );
      }
      expect(prompts[index]).not.toMatch(/made up|stale answer/);
      await send('Third question');
      const after = await replies();
      expect(JSON.stringify(after)).not.toMatch(/made up|stale answer/);
      expect(
        after
          .flatMap(calls)
          .filter(call => call.toolCallId === (fresh && delivery === 'unknown' ? 'external' : 'client')),
      ).toMatchObject([{ state: 'result', result: 'card shown' }]);
      expect(after.flatMap(calls).find(call => call.toolCallId === 'server')).toEqual(server);
      expect(after.filter(row => JSON.stringify(row.content.parts).includes('Original reply'))).toHaveLength(1);
      if (delivery !== 'window') expect(prompts[index + 1]).toContain('card shown');
    });
  });
});
