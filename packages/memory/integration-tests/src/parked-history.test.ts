import { Agent } from '@mastra/core/agent';
import { noopLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { MockLanguageModelV2, convertArrayToReadableStream } from 'ai-v5/test';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

for (const backend of ['memory', 'libsql']) {
  it.each(['rotate', 'rotate then reload', 'reload only'] as const)(
    `keeps client reply ownership with %s on ${backend}`,
    mode => checkHistory(backend, 'call', 'end', undefined, mode),
  );
  it.each(['park', 'end'] as const)(
    `merges a client result with the other call's stored result at %s on ${backend}`,
    phase => checkHistory(backend, 'call', phase, undefined, 'client'),
  );
  it(`warns but keeps the client result and reply if the history read fails on ${backend}`, () =>
    checkHistory(backend, 'call', 'end', undefined, 'failure'));
  for (const phase of ['park', 'end'] as const) {
    it.each(['before', 'during'] as const)(
      `keeps a history result after rotation when it is committed %s the ${phase} save on ${backend}`,
      timing => checkHistory(backend, 'call', phase, timing),
    );
  }
  it.each(['call', 'approval-requested', 'background'] as const)(
    `parking a turn keeps another turn’s newer result for %s on ${backend}`,
    state => checkHistory(backend, state, 'park'),
  );
  it(`keeps a result committed just before the parking write on ${backend}`, () =>
    checkHistory(backend, 'call', 'race'));
  it(`keeps a result when the next turn ends normally on ${backend}`, () => checkHistory(backend, 'call', 'end'));
}

async function checkHistory(
  backend: string,
  state: 'call' | 'approval-requested' | 'background',
  when: 'park' | 'race' | 'end',
  promoted?: 'before' | 'during',
  continuation?: 'client' | 'failure' | 'rotate' | 'rotate then reload' | 'reload only',
) {
  const storage = backend === 'memory' ? new InMemoryStore() : new LibSQLStore({ id: 'store', url: ':memory:' });
  await storage.init();
  const store = (await storage.getStore('memory'))!;
  const threadId = 'thread';
  const resourceId = 'user';
  const createdAt = new Date(Date.now() - 1000);
  const call = { toolName: 'guarded', toolCallId: 'a', args: {} };
  const task = (status: 'running' | 'completed') => ({ mastra: { backgroundTask: { taskId: 't1', status } } });
  const pending =
    state === 'background'
      ? { ...call, state: 'result' as const, result: 'placeholder' }
      : state === 'approval-requested'
        ? { ...call, state, approval: { id: 'ap' } }
        : { ...call, state };
  const clientPart = {
    type: 'tool-invocation' as const,
    toolInvocation: { toolName: 'client', toolCallId: 'client', state: 'call' as const, args: {} },
  };
  const previous = { id: 'previous', threadId, resourceId, createdAt, role: 'assistant' as const };
  await store.saveThread({ thread: { id: threadId, title: 'Test', resourceId, createdAt, updatedAt: createdAt } });
  await store.saveMessages({
    messages: [
      {
        ...previous,
        content: {
          format: 2,
          parts: [
            ...(continuation ? [clientPart] : []),
            {
              type: 'tool-invocation',
              toolInvocation: pending,
              ...(state === 'background' && { providerMetadata: task('running') }),
            },
          ],
        },
      },
    ],
  });
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const save = store.saveMessages.bind(store);
      const finishPrevious = () =>
        save({
          messages: [
            {
              ...previous,
              content: {
                format: 2,
                parts: [
                  ...(continuation ? [clientPart] : []),
                  {
                    type: 'tool-invocation',
                    toolInvocation: { ...call, state: 'result', result: 'done' },
                    ...(state === 'background' && { providerMetadata: task('completed') }),
                  },
                ],
              },
            },
          ],
        });
      if (continuation === 'failure') {
        vi.spyOn(store, 'listMessagesById').mockRejectedValueOnce(new Error('history lookup failed'));
      } else if (when === 'race' || promoted === 'during') {
        // Commit after any history lookup, just before the write that saves this turn's call.
        store.saveMessages = async args => {
          if (
            args.messages.some(m =>
              m.content.parts.some(
                p =>
                  (p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'b') ||
                  (p.type === 'text' && p.text === 'reply'),
              ),
            )
          )
            await finishPrevious();
          return save(args);
        };
      } else {
        await finishPrevious();
      }
      if (when === 'end')
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: 'reply' },
            { type: 'text-end', id: 'answer' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        };
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'tool-call', toolCallId: 'b', toolName: 'guarded', input: '{}' },
          {
            type: 'finish',
            finishReason: 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]),
      };
    },
  });
  const guarded = createTool({
    id: 'guarded',
    description: 'Needs approval',
    inputSchema: z.object({}),
    requireApproval: true,
    execute: async () => ({ ok: true }),
  });
  const memory = new Memory({ storage });
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'Test',
    model,
    memory,
    tools: { guarded },
    inputProcessors: [
      {
        id: 'resave-history',
        processInputStep: async ({ messageList, rotateResponseMessageId }) => {
          if (continuation) {
            if (continuation === 'rotate' || continuation === 'rotate then reload') rotateResponseMessageId?.();
            if (continuation === 'reload only' || continuation === 'rotate then reload') {
              const { messages } = await store.listMessages({ threadId, perPage: false });
              messageList.add(messages, 'memory');
            }
            return;
          }
          const history = messageList.get.remembered.db().find(m => m.id === previous.id)!;
          messageList.markForResave(history);
          if (promoted) {
            // Rotate before the first reply, while the last assistant row belongs to another turn.
            rotateResponseMessageId?.();
            expect(history.content.metadata?.mastra).toMatchObject({ responseBoundary: true });
          }
        },
      },
    ],
  });
  const warning = vi.fn();
  const logger = { ...noopLogger, warn: warning };
  new Mastra({ agents: { agent }, storage, logger });
  memory.__setLogger(logger);
  try {
    const output = await agent.stream(
      continuation
        ? [
            {
              id: previous.id,
              role: 'assistant',
              parts: [
                {
                  type: 'tool-client',
                  toolCallId: 'client',
                  state: 'output-available',
                  input: {},
                  output: 'client result',
                },
              ],
            },
          ]
        : 'Next',
      { memory: { thread: threadId, resource: resourceId } },
    );
    await output.consumeStream();
    expect(await output.finishReason).toBe(when === 'end' ? 'stop' : 'suspended');
    const { messages } = await store.listMessages({ threadId, perPage: false });
    const reply = messages.find(m => m.content.parts.some(p => p.type === 'text' && p.text === 'reply'));
    if (continuation === 'rotate' || continuation === 'rotate then reload') expect(reply?.id).not.toBe(previous.id);
    if (continuation === 'reload only') expect(reply?.id).toBe(previous.id);
    if (continuation === 'failure')
      expect(warning).toHaveBeenCalledWith(
        'Could not check stored tool results during message save',
        expect.anything(),
      );
    if (!continuation)
      expect(
        messages.some(m => m.role === 'user' && m.content.parts.some(p => p.type === 'text' && p.text === 'Next')),
      ).toBe(true);
    if (when === 'end')
      expect(messages.some(m => m.content.parts.some(p => p.type === 'text' && p.text === 'reply'))).toBe(true);
    expect(
      messages.flatMap(m => m.content.parts.flatMap(p => (p.type === 'tool-invocation' ? [p.toolInvocation] : []))),
    ).toEqual([
      ...(continuation
        ? [expect.objectContaining({ toolCallId: 'client', state: 'result', result: 'client result' })]
        : []),
      continuation === 'failure'
        ? expect.objectContaining({ toolCallId: 'a', state: 'call' })
        : expect.objectContaining({ toolCallId: 'a', state: 'result', result: 'done' }),
      ...(when === 'end' ? [] : [expect.objectContaining({ toolCallId: 'b', state: 'call' })]),
    ]);
  } finally {
    await storage.close();
  }
}
