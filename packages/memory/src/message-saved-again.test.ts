import type { MastraDBMessage } from '@mastra/core/memory';
import type { MemoryStorage } from '@mastra/core/storage';
import { InMemoryStore } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';
import { Memory } from './index';

const FIRST = new Date('2026-01-01T10:00:00.000Z');
const LATER = new Date('2026-01-01T12:00:00.000Z');

async function setup(save: (store: MemoryStorage, messages: MastraDBMessage[]) => Promise<MastraDBMessage[]>) {
  const storage = new InMemoryStore();
  const store = (await storage.getStore('memory'))!;
  const original = store.saveMessages.bind(store);
  const inner = Object.create(store, { saveMessages: { value: original } }) as MemoryStorage;
  vi.spyOn(store, 'saveMessages').mockImplementation(async ({ messages }) => ({
    messages: await save(inner, messages),
  }));

  const upsert = vi.fn().mockResolvedValue(['id']);
  const memory = new Memory({
    storage,
    vector: { upsert, createIndex: vi.fn(), describeIndex: vi.fn(), query: vi.fn().mockResolvedValue([]) } as any,
    embedder: {
      specificationVersion: 'v3',
      provider: 'test',
      modelId: 'test-model',
      doEmbed: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2]], usage: { tokens: 1 }, warnings: [] }),
    } as any,
    options: { semanticRecall: true },
  });
  const { id: threadId } = await memory.createThread({ resourceId: 'user' });
  const saveAt = (text: string, createdAt: Date) =>
    memory.saveMessages({
      messages: [
        {
          id: 'message',
          threadId,
          resourceId: 'user',
          role: 'user',
          createdAt,
          content: { format: 2, parts: [{ type: 'text', text }] },
        },
      ],
    });
  return { memory, threadId, saveAt, upsert };
}

it.each([{ queued: false }, { queued: true }])(
  'gives a signal the date it is saved with, not the date it was sent (queued: $queued)',
  async ({ queued }) => {
    const storage = new InMemoryStore();
    const store = (await storage.getStore('memory'))!;
    const memory = new Memory({ storage });
    const { id: threadId } = await memory.createThread({ resourceId: 'user' });
    const signal: MastraDBMessage = {
      id: 'signal',
      threadId,
      resourceId: 'user',
      role: 'user',
      createdAt: FIRST,
      content: { format: 2, parts: [{ type: 'text', text: 'hi' }] },
    };
    // A queued signal stays queued while the thread has a signal run.
    await store.setSignalRun({ threadId, runId: 'run' });
    await store.enqueuePendingSignal({ message: signal, queued });

    await memory.saveMessages({ messages: [{ ...signal, createdAt: LATER }] });

    const { messages } = await memory.recall({ threadId, resourceId: 'user' });
    expect(messages.map(({ id, createdAt }) => [id, createdAt])).toEqual([['signal', LATER]]);
  },
);

it.each([
  // Postgres, LibSQL
  [
    'keeps the stored date and returns the given one',
    async (store: MemoryStorage, messages: MastraDBMessage[]) => (await store.saveMessages({ messages })).messages,
  ],
  // MySQL, SQL Server
  [
    'keeps and returns the stored date',
    async (store: MemoryStorage, messages: MastraDBMessage[]) => {
      await store.saveMessages({ messages });
      return (await store.listMessagesById({ messageIds: messages.map(message => message.id) })).messages;
    },
  ],
  // Redis, DynamoDB
  [
    'replaces the stored message',
    async (store: MemoryStorage, messages: MastraDBMessage[]) => {
      await store.deleteMessages(messages.map(message => message.id));
      return (await store.saveMessages({ messages })).messages;
    },
  ],
])('gives a message saved again and its vector the first date on a storage that %s', async (_, save) => {
  const { memory, threadId, saveAt, upsert } = await setup(save);
  await saveAt('first', FIRST);
  await saveAt('edited', LATER);

  const { messages } = await memory.recall({ threadId, resourceId: 'user' });
  expect(messages.map(({ createdAt, content }) => [createdAt, content.parts])).toEqual([
    [FIRST, [{ type: 'text', text: 'edited' }]],
  ]);
  expect(upsert.mock.lastCall![0].metadata).toMatchObject([{ created_at: FIRST.toISOString() }]);
});
