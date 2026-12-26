import { createSampleMessageV2 } from '@internal/storage-test-utils';
import { MastraError } from '@mastra/core/error';
import type { MemoryStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');

describe('MSSQL saveThread on an existing thread id', async () => {
  const db = await createTestDatabase('save_thread');
  const store = db.openStore();
  let memory: MemoryStorage;

  beforeAll(async () => {
    await store.init();
    memory = (await store.getStore('memory'))!;
  });
  afterAll(() => db.drop());

  const threadOf = (
    id: string,
    fields: { resourceId?: string; title?: string; metadata?: Record<string, unknown> },
  ) => ({
    id,
    resourceId: 'user-1',
    title: 'Original',
    createdAt: new Date('2030-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-02-01T00:00:00.000Z'),
    ...fields,
  });

  async function seedThread(id: string) {
    await memory.saveThread({ thread: { ...threadOf(id, {}), createdAt: CREATED_AT, updatedAt: CREATED_AT } });
    await memory.saveMessages({ messages: [createSampleMessageV2({ threadId: id, resourceId: 'user-1' })] });
  }

  it('updates title and metadata but keeps the stored createdAt for the same owner', async () => {
    await seedThread('same-owner');

    const saved = await memory.saveThread({
      thread: threadOf('same-owner', { title: 'Renamed', metadata: { k: 'v' } }),
    });

    const expected = { ...threadOf('same-owner', { title: 'Renamed', metadata: { k: 'v' } }), createdAt: CREATED_AT };
    expect(saved).toEqual(expected);
    expect(await memory.getThreadById({ threadId: 'same-owner' })).toEqual(expected);
  });

  it('refuses a different owner and leaves the thread and its messages untouched', async () => {
    await seedThread('other-owner');
    const before = await memory.getThreadById({ threadId: 'other-owner' });

    const error = await memory
      .saveThread({ thread: threadOf('other-owner', { resourceId: 'user-2', title: 'Taken over' }) })
      .catch(e => e);

    expect(error).toBeInstanceOf(MastraError);
    expect(error.id).toBe('MASTRA_STORAGE_MSSQL_SAVE_THREAD_RESOURCE_ID_MISMATCH');
    expect(await memory.getThreadById({ threadId: 'other-owner' })).toEqual(before);
    const { messages } = await memory.listMessages({ threadId: 'other-owner' });
    expect(messages.map(message => message.resourceId)).toEqual(['user-1']);
  });

  // SQL Server's default collation compares 'USER-1' and 'user-1 ' as equal to 'user-1'.
  it.each(['USER-1', 'user-1 '])('refuses the owner %j for a thread of user-1', async resourceId => {
    const id = `similar-owner-${resourceId}`;
    await seedThread(id);
    const before = await memory.getThreadById({ threadId: id });

    const error = await memory.saveThread({ thread: threadOf(id, { resourceId, title: 'Taken over' }) }).catch(e => e);

    expect(error.id).toBe('MASTRA_STORAGE_MSSQL_SAVE_THREAD_RESOURCE_ID_MISMATCH');
    expect(await memory.getThreadById({ threadId: id })).toEqual(before);
  });

  it('still moves the thread and its messages through updateThreadResourceId', async () => {
    await seedThread('transfer');

    await memory.updateThreadResourceId({ threadId: 'transfer', resourceId: 'user-2' });

    expect(await memory.getThreadById({ threadId: 'transfer' })).toMatchObject({
      resourceId: 'user-2',
      createdAt: CREATED_AT,
    });
    const { messages } = await memory.listMessages({ threadId: 'transfer' });
    expect(messages.map(message => message.resourceId)).toEqual(['user-2']);
  });
});
