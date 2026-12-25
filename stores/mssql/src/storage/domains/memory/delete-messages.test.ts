import { expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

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
