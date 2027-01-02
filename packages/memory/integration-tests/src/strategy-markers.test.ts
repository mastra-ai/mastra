import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { expect, it } from 'vitest';

const text = `<observations>
<thread id="B">
* User asked about B
<thread-title>B title</thread-title>
</thread>
</observations>`;

for (const adapter of ['memory', 'libsql'])
  for (const kind of ['title', 'lifecycle'])
    for (const fail of kind === 'lifecycle' ? [false, true] : [false])
      it(`${adapter} ${kind} fail=${fail}: observing B leaves A's stored reply alone`, async () => {
        const storage = adapter === 'memory' ? new InMemoryStore() : new LibSQLStore({ id: 'x', url: ':memory:' });
        await storage.init();
        const store = (await storage.getStore('memory'))!;
        const resourceId = `r-${adapter}-${kind}-${fail}`;
        let whileObserving = async () => {};
        const model = new MockLanguageModelV2({
          doStream: async () => {
            await whileObserving();
            if (fail) throw new Error('observer down');
            return {
              stream: convertArrayToReadableStream([
                { type: 'stream-start' as const, warnings: [] },
                { type: 'response-metadata' as const, id: 'o', modelId: 'mock', timestamp: new Date() },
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
        const memory = new Memory({
          storage,
          options: {
            observationalMemory: {
              scope: 'resource',
              observation: { model, messageTokens: 10, threadTitle: kind === 'title' },
              reflection: { model, observationTokens: 1e6 },
            },
          },
        });
        const row = (
          threadId: string,
          id: string,
          role: MastraDBMessage['role'],
          at: number,
          parts: MastraDBMessage['content']['parts'],
        ): MastraDBMessage => ({
          threadId,
          resourceId,
          id,
          role,
          createdAt: new Date(at),
          content: { format: 2, parts },
        });
        const tool = (state: 'call' | 'result') => ({
          type: 'tool-invocation' as const,
          toolInvocation: {
            toolCallId: 'c',
            toolName: 'lookup',
            args: {},
            ...(state === 'result' ? { state, result: 'FINISHED' } : { state }),
          },
        });
        // A's reply is fully observed up to its last marker, as after any earlier cycle.
        const ended = {
          type: 'data-om-observation-end' as const,
          data: { cycleId: 'old', threadId: 'A', operationType: 'observation' },
        };
        const now = Date.now() - 60000;
        const aRow = (state: 'call' | 'result') =>
          row('A', 'a-reply', 'assistant', now + 2, kind === 'title' ? [tool(state)] : [tool(state), ended]);
        for (const t of ['A', 'B']) await memory.createThread({ threadId: t, resourceId });
        await memory.saveMessages({
          messages: [
            row('B', 'b-ask', 'user', now, [{ type: 'text' as const, text: 'long question about B '.repeat(100) }]),
            row('B', 'b-reply', 'assistant', now + 1, [{ type: 'text' as const, text: 'answer about B '.repeat(100) }]),
            aRow('call'),
          ],
        });
        const rows = async (threadId: string) =>
          (await store.listMessages({ threadId, resourceId, perPage: false })).messages;
        const list = new MessageList({ threadId: 'B', resourceId });
        list.add([...structuredClone(await rows('B')), ...structuredClone(await rows('A'))], 'memory');
        let expected: MastraDBMessage[] | undefined;
        whileObserving = async () => {
          if (expected) return;
          await memory.saveMessages({ messages: [aRow('result')] });
          expected = structuredClone(await rows('A'));
        };
        const om = (await memory.omEngine)!;
        const observation = om.observe({
          threadId: 'B',
          resourceId,
          messages: await rows('B'),
          messageList: list,
          force: true,
        });
        if (fail) await expect(observation).rejects.toThrow(/observer down/i);
        else await observation;
        await memory.settled();
        expect(expected, 'observer ran').toBeDefined();
        expect(await rows('A')).toEqual(expected);
        const markers = (await rows('B')).flatMap(m => m.content.parts.map(p => p.type));
        expect(markers).toContain(
          kind === 'title' ? 'data-om-thread-update' : fail ? 'data-om-observation-failed' : 'data-om-observation-end',
        );
      }, 60000);
