import { createSampleMessageV2 } from '@internal/storage-test-utils';
import { MastraError } from '@mastra/core/error';
import type { MemoryStorage } from '@mastra/core/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');

describe('MySQL saveThread on an existing thread id', async () => {
  const { open } = await useStoreDatabase('save_thread');
  const store = open('save-thread');
  let memory: MemoryStorage;

  beforeAll(async () => {
    await store.init();
    memory = (await store.getStore('memory'))!;
  });

  async function seedThread(id: string) {
    await memory.saveThread({
      thread: {
        id,
        resourceId: 'user-1',
        title: 'Original',
        metadata: {},
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
      },
    });
    await memory.saveMessages({
      messages: [createSampleMessageV2({ threadId: id, resourceId: 'user-1', content: { content: 'hello' } })],
    });
  }

  it('updates title and metadata but keeps the stored createdAt for the same owner', async () => {
    await seedThread('same-owner');
    const updatedAt = new Date('2026-02-01T00:00:00.000Z');

    const saved = await memory.saveThread({
      thread: {
        id: 'same-owner',
        resourceId: 'user-1',
        title: 'Renamed',
        metadata: { k: 'v' },
        createdAt: new Date('2030-01-01T00:00:00.000Z'),
        updatedAt,
      },
    });

    const expected = {
      id: 'same-owner',
      resourceId: 'user-1',
      title: 'Renamed',
      metadata: { k: 'v' },
      createdAt: CREATED_AT,
      updatedAt,
    };
    expect(saved).toEqual(expected);
    expect(await memory.getThreadById({ threadId: 'same-owner' })).toEqual(expected);
  });

  it.each(['user-2', 'USER-1'])('refuses the owner %s and leaves the thread untouched', async resourceId => {
    const id = `other-owner-${resourceId}`;
    await seedThread(id);

    const later = new Date('2030-01-01T00:00:00.000Z');
    const error = await memory
      .saveThread({ thread: { id, resourceId, title: 'Taken', metadata: {}, createdAt: later, updatedAt: later } })
      .catch(e => e);

    expect(error).toBeInstanceOf(MastraError);
    expect(error.id).toBe('MASTRA_STORAGE_MYSQL_SAVE_THREAD_RESOURCE_ID_MISMATCH');
    expect(await memory.getThreadById({ threadId: id })).toMatchObject({
      resourceId: 'user-1',
      title: 'Original',
      createdAt: CREATED_AT,
    });
  });

  it('still moves the thread and its messages through updateThreadResourceId', async () => {
    await seedThread('transfer');

    await memory.updateThreadResourceId({ threadId: 'transfer', resourceId: 'user-2' });

    expect(await memory.getThreadById({ threadId: 'transfer' })).toMatchObject({
      resourceId: 'user-2',
      createdAt: CREATED_AT,
    });
    const { messages } = await memory.listMessages({ threadId: 'transfer' });
    expect(messages.map(m => m.resourceId)).toEqual(['user-2']);
  });
});
