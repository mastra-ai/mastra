import { createSampleMessageV2, createSampleThread, createThreadMoveTest } from '@internal/storage-test-utils';
import type { MemoryStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

describe('MSSQL thread owner', async () => {
  const db = await createTestDatabase('save_thread');
  const store = db.openStore();
  let memory: MemoryStorage;

  beforeAll(async () => {
    await store.init();
    memory = (await store.getStore('memory'))!;
  });
  afterAll(() => db.drop());

  createThreadMoveTest({
    storage: store,
    refuseOwner: resourceId =>
      store.pool
        .request()
        .query(`ALTER TABLE mastra_messages ADD CONSTRAINT refused_owner CHECK ([resourceId] <> '${resourceId}')`),
  });

  // SQL Server's default collation compares 'USER-1' and 'user-1 ' as equal to 'user-1'.
  it.each(['USER-1', 'user-1 '])('refuses the owner %j for a thread of user-1', async resourceId => {
    const thread = await memory.saveThread({ thread: createSampleThread({ resourceId: 'user-1' }) });
    const before = await memory.getThreadById({ threadId: thread.id });

    await expect(memory.saveThread({ thread: { ...thread, resourceId, title: 'Taken over' } })).rejects.toMatchObject({
      id: 'MASTRA_STORAGE_MSSQL_SAVE_THREAD_RESOURCE_ID_MISMATCH',
    });
    expect(await memory.getThreadById({ threadId: thread.id })).toEqual(before);
  });

  // A write that locks a message before its thread, as an older version of this package does. The
  // server ends one side of the deadlock, here always the move, since the other has a higher priority.
  it('moves a thread although its first attempt loses a deadlock', async () => {
    await memory.saveThread({ thread: createSampleThread({ id: 'deadlock', resourceId: 'user-1' }) });
    await memory.saveMessages({ messages: [createSampleMessageV2({ threadId: 'deadlock', resourceId: 'user-1' })] });
    const other = store.pool.transaction();
    await other.begin();
    try {
      // `batch`, because a SET sent with `query` ends with its statement.
      await other
        .request()
        .batch(`SET DEADLOCK_PRIORITY HIGH; UPDATE mastra_messages SET [role] = [role] WHERE thread_id = 'deadlock'`);
      const { recordset } = await other.request().query('SELECT @@SPID AS id');
      const move = memory.updateThreadResourceId({ threadId: 'deadlock', resourceId: 'user-2' });
      move.catch(() => {});
      await vi.waitFor(
        async () => {
          const blocked = await store.pool
            .request()
            .input('id', recordset[0].id)
            .query('SELECT 1 AS found FROM sys.dm_exec_requests WHERE blocking_session_id = @id');
          expect(blocked.recordset).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      await other.request().query(`UPDATE mastra_threads SET title = title WHERE id = 'deadlock'`);
      await other.request().batch('SET DEADLOCK_PRIORITY NORMAL');
      await other.commit();
      expect(await move).toMatchObject({ resourceId: 'user-2' });
    } catch (error) {
      await other.rollback().catch(() => {});
      throw error;
    }
    const { messages } = await memory.listMessages({ threadId: 'deadlock' });
    expect(messages.map(message => message.resourceId)).toEqual(['user-2']);
  });
});
