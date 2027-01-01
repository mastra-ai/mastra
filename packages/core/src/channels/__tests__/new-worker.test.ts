import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';

/** Delivers events as JSON, as a pubsub that reaches other processes does. */
class JsonPubSub extends EventEmitterPubSub {
  override publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

function discordLikeAdapter(connect: () => Promise<void>) {
  return {
    name: 'discord',
    userName: 'Bot',
    initialize: connect,
    postMessage: vi.fn(async (_threadId: string, _content: unknown) => ({ id: 'reply', text: '' })),
    editMessage: vi.fn(async (_threadId: string, _id: string, _content: unknown) => {}),
    deleteMessage: async () => {},
    addReaction: async () => {},
    removeReaction: async () => {},
    handleWebhook: async () => new Response('ok'),
    fetchMessages: async () => [],
    encodeThreadId: (...parts: string[]) => parts.join(':'),
    decodeThreadId: (id: string) => id.split(':'),
    channelIdFromThreadId: (id: string) => id.split(':').slice(0, 2).join(':'),
    renderFormatted: (text: string) => text,
    fetchThread: async () => null,
    startTyping: async () => {},
    parseMessage: (raw: unknown) => raw,
  } as any;
}

const running: Mastra[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map(mastra => mastra.shutdown({ drainTimeout: 0 })));
});

it('posts the reply of a run that a new worker picks up before its channels have started', async () => {
  const storage = new InMemoryStore();
  const pubsub = new JsonPubSub();
  const modelCalled = Promise.withResolvers<void>();
  const model = new MockLanguageModelV2({
    doStream: async () => {
      modelCalled.resolve();
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'r-1', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 't-1' },
          { type: 'text-delta', id: 't-1', delta: 'Here is your answer' },
          { type: 'text-end', id: 't-1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      };
    },
  });
  const startProcess = (adapter: unknown, workers?: false) => {
    const agent = new Agent({
      id: 'bot',
      name: 'bot',
      instructions: 'Answer briefly.',
      model,
      memory: new MockMemory({ storage }),
      channels: { adapters: { discord: { adapter, streaming: true } as any } },
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({ agents: { bot: agent }, storage, pubsub, workers, logger: false }) as Mastra;
    running.push(mastra);
    return mastra;
  };
  const memoryStore = await storage.getStore('memory');
  await memoryStore!.saveThread({
    thread: {
      id: 'channel-thread',
      resourceId: 'channel-user',
      title: '',
      createdAt: new Date(),
      updatedAt: new Date(),
      metadata: { channel_platform: 'discord', channel_externalThreadId: 'discord:G1:C1' },
    },
  });

  const web = discordLikeAdapter(async () => {});
  const connected = Promise.withResolvers<void>();
  const worker = discordLikeAdapter(() => connected.promise);
  const webMastra = startProcess(web, false);
  await startProcess(worker).startWorkers();

  const output = await webMastra
    .getAgent('bot')
    .stream('Hello', { memory: { thread: 'channel-thread', resource: 'channel-user' } });
  const finished = output.consumeStream();
  // A run that doesn't wait for the channels answers now. One that waits hasn't called the model yet.
  await Promise.race([modelCalled.promise, new Promise(resolve => setTimeout(resolve, 1_000))]);
  await new Promise(resolve => setTimeout(resolve, 100));
  connected.resolve();
  await finished;

  await vi.waitFor(() => expect(JSON.stringify(worker.editMessage.mock.calls)).toContain('Here is your answer'));
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  expect(web.postMessage).not.toHaveBeenCalled();
});
