import { randomUUID } from 'node:crypto';
import { InMemoryStore } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';
import { Memory } from './index';

// Two processes save one new thread id for different resources. The storage refuses the second one,
// which read the thread before the first one stored it.
it('leaves the thread of another resource alone when the storage refuses the save', async () => {
  const storage = new InMemoryStore();
  const memory = new Memory({ storage });
  const threadId = `thread-${randomUUID()}`;
  await memory.createThread({ threadId, resourceId: 'first', title: 'First' });

  const store = (await storage.getStore('memory'))!;
  const refused = new Error('belongs to a different resource');
  vi.spyOn(store, 'getThreadById').mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  vi.spyOn(store, 'saveThread').mockRejectedValueOnce(refused);
  await expect(memory.createThread({ threadId, resourceId: 'second' })).rejects.toBe(refused);
  vi.restoreAllMocks();

  expect(await memory.getThreadById({ threadId })).toMatchObject({ resourceId: 'first', title: 'First' });
});
