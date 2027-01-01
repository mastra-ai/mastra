import { createSampleThread, createThreadMoveTest } from '@internal/storage-test-utils';
import { expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

const { open, pool } = await useStoreDatabase('save_thread');

createThreadMoveTest({
  storage: open('thread-move'),
  refuseOwner: resourceId =>
    pool.query(`ALTER TABLE mastra_messages ADD CONSTRAINT refused_owner CHECK (resourceId <> '${resourceId}')`),
  moveDuring: async (threadId, resourceId, during) => {
    const connection = await pool.getConnection();
    await connection.beginTransaction();
    await connection.query('UPDATE mastra_threads SET resourceId = ? WHERE id = ?', [resourceId, threadId]);
    await during();
    await connection.commit();
    connection.release();
  },
});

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
