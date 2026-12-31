import type { MastraDBMessage } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';
import { Memory } from './index';

// MySQL and SQL Server return the message as it is stored, with the date of its first save.
it('saves a message again with another date on a storage that returns the stored one', async () => {
  const storage = new InMemoryStore();
  const store = (await storage.getStore('memory'))!;
  const save = store.saveMessages.bind(store);
  vi.spyOn(store, 'saveMessages').mockImplementation(async args => {
    await save(args);
    return store.listMessagesById({ messageIds: args.messages.map(message => message.id) });
  });

  const memory = new Memory({ storage });
  const { id: threadId } = await memory.createThread({ resourceId: 'user' });
  const messageAt = (text: string, date: string): MastraDBMessage => ({
    id: 'message',
    threadId,
    resourceId: 'user',
    role: 'user',
    createdAt: new Date(date),
    content: { format: 2, parts: [{ type: 'text', text }] },
  });
  await memory.saveMessages({ messages: [messageAt('first', '2026-01-01T10:00:00.000Z')] });
  await memory.saveMessages({ messages: [messageAt('edited', '2026-01-01T12:00:00.000Z')] });

  const { messages } = await memory.recall({ threadId, resourceId: 'user' });
  expect(messages.map(({ createdAt, content }) => [createdAt, content.parts])).toEqual([
    [new Date('2026-01-01T10:00:00.000Z'), [{ type: 'text', text: 'edited' }]],
  ]);
});
