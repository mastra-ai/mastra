import { createSampleMessageV2, createSampleThread } from '@internal/storage-test-utils';
import type { StorageThreadType } from '@mastra/core/memory';
import { expect, it } from 'vitest';
import { createTestDatabase } from '../../test-database';

it('lists new messages with the same createdAt in the order they were saved', async () => {
  const db = await createTestDatabase('save_order');
  try {
    const store = db.openStore();
    await store.init();
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const messages = ['z-user', 'm-stored', 'a-assistant'].map(id => ({
      ...createSampleMessageV2({
        threadId: thread.id,
        resourceId: thread.resourceId,
        createdAt: new Date('2026-01-01T10:00:00.000Z'),
      }),
      id,
    }));
    await memory.saveMessages({ messages: [messages[1]!] });
    await memory.saveMessages({ messages });

    const listed = await memory.listMessages({ threadId: thread.id });
    expect(listed.messages.map(({ id }) => id)).toEqual(['m-stored', 'z-user', 'a-assistant']);
  } finally {
    await db.drop();
  }
}, 60_000);
