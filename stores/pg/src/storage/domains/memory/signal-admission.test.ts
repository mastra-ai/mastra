import { randomUUID } from 'node:crypto';
import { createSignalAdmissionTest } from '@internal/storage-test-utils';
import { Pool } from 'pg';
import { afterAll, describe } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString } from '../../test-utils';

// Signal run admission on Postgres: the shared conformance suite. Two stores with their own pools on one database
// stand in for two processes; every case runs on plain and on pipelined pools, since the admission sends its writes
// as one flight.
describe.each([
  { mode: 'plain', pipeline: false },
  { mode: 'pipelined', pipeline: true },
])('Postgres signal run admission on $mode pools', ({ mode, pipeline }) => {
  const schemaName = `admit_${mode}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const pools = [0, 1].map(() => new Pool({ connectionString, pipeline }));
  const stores = pools.map((pool, index) => new PostgresStore({ id: `admit-${mode}-${index}`, pool, schemaName }));
  const admin = new Pool({ connectionString });

  afterAll(async () => {
    try {
      await Promise.allSettled(stores.map(store => store.close()));
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await Promise.allSettled([...pools, admin].map(pool => pool.end()));
    }
  });

  createSignalAdmissionTest({
    storage: stores[0]!,
    peerStorage: stores[1]!,
    iterations: 30,
    inspect: {
      async signalRows(threadId) {
        const { rows } = await admin.query<{ id: string; thread_id: string }>(
          `SELECT id, thread_id FROM "${schemaName}"."mastra_messages" WHERE thread_id LIKE 'mastra-queue:%:' || $1 ORDER BY id`,
          [threadId],
        );
        return Object.fromEntries(rows.map(row => [row.id, row.thread_id.replace(threadId, 'T')]));
      },
      async fenceGeneration(runId) {
        const { rows } = await admin.query<{ generation: string }>(
          `SELECT generation FROM "${schemaName}"."mastra_memory_run_fences" WHERE "runId" = $1`,
          [runId],
        );
        return rows[0] && Number(rows[0].generation);
      },
    },
  });
});
