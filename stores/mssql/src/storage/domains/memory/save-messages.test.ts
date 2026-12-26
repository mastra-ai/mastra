import { createSampleMessageV2, createSampleThread } from '@internal/storage-test-utils';
import type { StorageThreadType } from '@mastra/core/memory';
import { expect, it } from 'vitest';
import { createTestDatabase } from '../../test-database';

it('keeps the place of a message in its conversation when it is saved again', async () => {
  const db = await createTestDatabase('save_messages');
  try {
    const store = db.openStore();
    await store.init();
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const messageAt = (createdAt: string) =>
      createSampleMessageV2({ threadId: thread.id, resourceId: thread.resourceId, createdAt: new Date(createdAt) });
    const [first, second] = [messageAt('2026-01-01T10:00:00.000Z'), messageAt('2026-01-01T10:01:00.000Z')];
    await memory.saveMessages({ messages: [first, second] });

    const edited = { ...first.content, parts: [{ type: 'text' as const, text: 'edited' }] };
    await memory.saveMessages({
      messages: [{ ...first, content: edited, createdAt: new Date('2026-01-01T12:00:00.000Z') }],
    });

    const { messages } = await memory.listMessages({ threadId: thread.id });
    expect(messages.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual(
      [first, second].map(({ id, createdAt }) => ({ id, createdAt })),
    );
    expect(messages[0]!.content.parts).toEqual(edited.parts);
  } finally {
    await db.drop();
  }
}, 60_000);
