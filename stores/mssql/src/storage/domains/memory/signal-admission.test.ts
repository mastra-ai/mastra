import { createSignalAdmissionTest } from '@internal/storage-test-utils';
import sql from 'mssql';
import { afterAll, describe, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Two stores with their own pools on one database stand in for two processes. With
// READ_COMMITTED_SNAPSHOT on, as on Azure SQL Database, plain reads take no locks.
describe.each([false, true])('MSSQL signal run admission (row versioning %s)', async rowVersioning => {
  const db = await createTestDatabase('admission', { rowVersioning });
  const [storage, peerStorage] = [db.openStore(), db.openStore()];
  afterAll(() => db.drop());

  createSignalAdmissionTest({
    storage,
    peerStorage,
    iterations: 30,
    inspect: {
      async signalRows(threadId) {
        const { recordset } = await storage.pool
          .request()
          .input('suffix', `:${threadId}`)
          .query<{ id: string; thread_id: string }>(
            `SELECT id, thread_id FROM mastra_messages WHERE thread_id LIKE 'mastra-queue:%' + @suffix ORDER BY id`,
          );
        return Object.fromEntries(recordset.map(row => [row.id, row.thread_id.replace(threadId, 'T')]));
      },
      async fenceGeneration(runId) {
        const { recordset } = await storage.pool
          .request()
          .input('runId', sql.NVarChar, runId)
          .query('SELECT generation FROM mastra_memory_run_fences WHERE runId = @runId');
        return recordset[0] && Number(recordset[0].generation);
      },
    },
  });
});
