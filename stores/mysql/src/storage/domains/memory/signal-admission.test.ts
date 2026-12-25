import { createSignalAdmissionTest } from '@internal/storage-test-utils';
import type { RowDataPacket } from 'mysql2/promise';
import { describe, vi } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Two stores with their own pools on one database stand in for two processes.
describe('MySQL signal run admission', async () => {
  const { open, pool } = await useStoreDatabase('admit');

  createSignalAdmissionTest({
    storage: open('admit-a'),
    peerStorage: open('admit-b'),
    iterations: 30,
    inspect: {
      async signalRows(threadId) {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT id, thread_id FROM mastra_messages WHERE thread_id LIKE ? ORDER BY id`,
          [`mastra-queue:%:${threadId}`],
        );
        return Object.fromEntries(rows.map(row => [row.id, String(row.thread_id).replace(threadId, 'T')]));
      },
      async fenceGeneration(runId) {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT generation FROM mastra_memory_run_fences WHERE runId = ?`,
          [runId],
        );
        return rows[0] && Number(rows[0].generation);
      },
    },
  });
});
