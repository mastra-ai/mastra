import { createSampleMessageV2, createSampleThread } from '@internal/storage-test-utils';
import type { StorageThreadType } from '@mastra/core/memory';
import { expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

// The read holds the thread's index entry while it waits for the row. The writer holds the row and
// then needs the index entry. The writer has the higher priority, so the server ends the read.
it('reads included messages although its first attempt loses a deadlock', async () => {
  const db = await createTestDatabase('read_deadlock');
  try {
    const store = db.openStore();
    await store.init();
    const memory = (await store.getStore('memory'))!;
    const thread = await memory.saveThread({ thread: createSampleThread() as StorageThreadType });
    const messages = [1, 2].map(minute =>
      createSampleMessageV2({
        threadId: thread.id,
        resourceId: thread.resourceId,
        createdAt: new Date(Date.UTC(2026, 0, 1, 10, minute)),
      }),
    );
    await memory.saveMessages({ messages });
    // Enough messages in other threads that the server reads a thread through its index.
    await store.pool.request().query(
      `INSERT INTO mastra_messages (id, thread_id, content, [createdAt], role, type)
      SELECT TOP 5000 CONCAT('other-', n), CONCAT('other-', n % 500), REPLICATE('x', 500), SYSUTCDATETIME(), 'user', 'v2'
      FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_columns) AS numbers;
      UPDATE STATISTICS mastra_messages;`,
    );

    const writer = store.pool.transaction();
    await writer.begin();
    const move = (threadId: string) =>
      writer
        .request()
        .input('id', messages[1]!.id)
        .input('threadId', threadId)
        .query('UPDATE mastra_messages SET thread_id = @threadId WHERE id = @id');
    try {
      // `batch`, because a SET sent with `query` ends with its statement.
      const { recordset } = await writer.request().batch('SET DEADLOCK_PRIORITY HIGH; SELECT @@SPID AS id');
      await writer
        .request()
        .input('id', messages[1]!.id)
        .query('UPDATE mastra_messages SET [role] = [role] WHERE id = @id');
      const read = memory.listMessages({
        threadId: thread.id,
        perPage: 0,
        include: [{ id: messages[0]!.id, withNextMessages: 1 }],
      });
      read.catch(() => {});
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
      await move('elsewhere');
      await move(thread.id);
      await writer.request().batch('SET DEADLOCK_PRIORITY NORMAL');
      await writer.commit();
      expect((await read).messages.map(({ id }) => id)).toEqual(messages.map(({ id }) => id));
    } catch (error) {
      await writer.rollback().catch(() => {});
      throw error;
    }
  } finally {
    await db.drop();
  }
}, 60_000);
