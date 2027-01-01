import { createSampleMessageV2, createSampleThread } from '@internal/storage-test-utils';
import type { StorageThreadType } from '@mastra/core/memory';
import { expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

// A database restored from an older server keeps its compatibility level. OPENJSON needs level 130.
it('deletes more messages than a request has parameters on an old compatibility level', async () => {
  const db = await createTestDatabase('delete_level_120');
  try {
    const store = db.openStore();
    await store.init();
    await store.pool.request().query('ALTER DATABASE CURRENT SET COMPATIBILITY_LEVEL = 120');
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const message = () => createSampleMessageV2({ threadId: thread.id, resourceId: thread.resourceId });
    const [kept, deleted] = [message(), message()];
    await memory.saveMessages({ messages: [kept, deleted] });

    await memory.deleteMessages([...Array.from({ length: 2_500 }, (_, i) => `missing-${i}`), deleted.id]);

    const { messages } = await memory.listMessages({ threadId: thread.id });
    expect(messages.map(({ id }) => id)).toEqual([kept.id]);
  } finally {
    await db.drop();
  }
}, 60_000);

it('stamps a thread with the exact client time when deleting messages', async () => {
  const db = await createTestDatabase('delete_messages');
  try {
    const store = db.openStore();
    await store.init();
    const memory = (await store.getStore('memory'))!;
    const threadId = 'thread';
    const resourceId = 'resource';
    const createdAt = new Date();
    await memory.saveThread({
      thread: { id: threadId, title: 'Example', resourceId, createdAt, updatedAt: createdAt },
    });
    await memory.saveMessages({
      messages: [
        {
          id: 'message',
          threadId,
          resourceId,
          createdAt,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'hello' }] },
        },
      ],
    });

    // DATETIME rounds this millisecond down. The thread column is DATETIME2.
    const deletedAt = new Date('2040-01-01T12:00:00.001Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(deletedAt);
      await memory.deleteMessages(['message']);
    } finally {
      vi.useRealTimers();
    }
    expect((await memory.getThreadById({ threadId }))?.updatedAt).toEqual(deletedAt);
  } finally {
    await db.drop();
  }
}, 60_000);
