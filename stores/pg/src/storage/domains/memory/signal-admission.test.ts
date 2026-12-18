import { randomUUID } from 'node:crypto';
import { createSampleThread, createSignalAdmissionTest } from '@internal/storage-test-utils';
import { createSignal } from '@mastra/core/agent';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import type { MemoryStorage, RunFence } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString } from '../../test-utils';

// Signal run admission on Postgres: the shared conformance suite, plus the races whose order only Postgres
// lets a test fix. Two stores with their own pools on one database stand in for two processes; every case
// runs on plain and on pipelined pools, since the admission sends its writes as one flight.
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

  // The admission and the cancel both wait on the thread row, held here, and Postgres lets them through in
  // the order they queued. Each order is forced, so both outcomes are proven on every run.
  describe('admission and cancel of its input in a fixed order', () => {
    let memory: MemoryStorage;
    let peer: MemoryStorage;
    let clock = Date.now() - 600_000;

    beforeAll(async () => {
      memory = (await stores[0]!.getStore('memory'))!;
      peer = (await stores[1]!.getStore('memory'))!;
    });

    const newRun = () => `run-${randomUUID()}`;

    async function claimed(runId: string): Promise<RunFence> {
      const fence = { runId, generation: 1, ownerId: `owner-${randomUUID()}` };
      expect(await memory.raiseRunFence(fence)).toBe(true);
      return fence;
    }

    async function send(thread: StorageThreadType, toRunId: string, queued = false): Promise<MastraDBMessage> {
      const message = createSignal({ type: 'user', contents: 'a signal', createdAt: new Date(++clock) }).toDBMessage({
        threadId: thread.id,
        resourceId: thread.resourceId,
      });
      expect(await memory.enqueuePendingSignal({ message, toRunId, ...(queued && { queued }) })).toBe('accepted');
      return message;
    }

    async function rowsOf(thread: StorageThreadType): Promise<Record<string, string>> {
      const { rows } = await admin.query<{ id: string; thread_id: string }>(
        `SELECT id, thread_id FROM "${schemaName}"."mastra_messages" WHERE thread_id LIKE 'mastra-queue:%:' || $1`,
        [thread.id],
      );
      return Object.fromEntries(rows.map(row => [row.id, row.thread_id.replace(thread.id, 'T')]));
    }

    /** H ran and ended, leaving `kept` pending for the next run. */
    async function afterRunEnded() {
      const thread = await memory.saveThread({
        thread: createSampleThread({ date: new Date(Date.now() - 60_000) }) as StorageThreadType,
      });
      const h = await claimed(newRun());
      expect(await memory.tryAdmitSignalRun!({ threadId: thread.id, resourceId: thread.resourceId, fence: h })).toEqual(
        { acquired: true },
      );
      const kept = await send(thread, h.runId, true);
      await memory.closeSignalRun({ threadId: thread.id, runId: h.runId, consumedIds: [], fence: h });
      expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:pending:T' });
      return { thread, kept };
    }

    /** Holds the thread row while `calls` start one after another, each once the previous one waits on a lock. */
    async function whileThreadLocked(thread: StorageThreadType, calls: (() => Promise<unknown>)[]) {
      const holder = await admin.connect();
      const started: Promise<unknown>[] = [];
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM "${schemaName}"."mastra_threads" WHERE id = $1 FOR UPDATE`, [thread.id]);
        for (const call of calls) {
          started.push(call());
          await waitForLockWaiters(started.length);
        }
      } finally {
        await holder.query('COMMIT');
        holder.release();
      }
      return Promise.all(started);
    }

    async function waitForLockWaiters(count: number): Promise<void> {
      for (let attempt = 0; attempt < 500; attempt++) {
        const { rows } = await admin.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND datname = current_database() AND query LIKE '%' || $1 || '%'`,
          [schemaName],
        );
        if (rows[0]!.waiting >= count) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`fewer than ${count} statements waited on a lock`);
    }

    it.each(['admission', 'cancel'] as const)('lets only the first to queue win (%s first)', async first => {
      const { thread, kept } = await afterRunEnded();
      const f = await claimed(newRun());
      const calls = {
        admission: () =>
          memory.tryAdmitSignalRun!({
            threadId: thread.id,
            resourceId: thread.resourceId,
            fence: f,
            inputIds: [kept.id],
          }),
        cancel: () => peer.cancelPendingSignals({ threadId: thread.id, ids: [kept.id] }),
      };
      const results = await whileThreadLocked(thread, [
        first === 'admission' ? calls.admission : calls.cancel,
        first === 'admission' ? calls.cancel : calls.admission,
      ]);
      const [admitted, cancelledIds] = first === 'admission' ? results : [results[1], results[0]];
      if (first === 'admission') {
        expect(admitted).toEqual({ acquired: true });
        expect(cancelledIds).toEqual([]);
        expect(await rowsOf(thread)).toEqual({ [kept.id]: 'mastra-queue:taken:T' });
        expect(await memory.getSignalRun({ threadId: thread.id })).toBe(f.runId);
      } else {
        expect(admitted).toEqual({ acquired: false, holder: null, inputGone: true });
        expect(cancelledIds).toEqual([kept.id]);
        expect(await rowsOf(thread)).toEqual({});
        expect(await memory.getSignalRun({ threadId: thread.id })).toBeNull();
      }
    });
  });
});
