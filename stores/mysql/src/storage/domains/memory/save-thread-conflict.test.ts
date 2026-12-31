import { createSampleThread } from '@internal/storage-test-utils';
import { expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

const { open } = await useStoreDatabase('save_thread');

// MySQL's default collation compares 'USER-1' as equal to 'user-1'.
it('refuses to save a thread for an owner whose id differs only in case', async () => {
  const store = open('save-thread');
  await store.init();
  const memory = (await store.getStore('memory'))!;
  const thread = await memory.saveThread({ thread: createSampleThread({ resourceId: 'user-1' }) });

  await expect(memory.saveThread({ thread: { ...thread, resourceId: 'USER-1' } })).rejects.toMatchObject({
    id: 'MASTRA_STORAGE_MYSQL_SAVE_THREAD_RESOURCE_ID_MISMATCH',
  });
  expect((await memory.getThreadById({ threadId: thread.id }))!.resourceId).toBe('user-1');
});
