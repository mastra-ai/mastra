import { randomUUID } from 'node:crypto';
import type { MemoryStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PostgresStore } from '../../index';
import { TEST_CONFIG } from '../../test-utils';

const schemaName = `om_flag_live_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

/**
 * A pool on the test database that records every statement its connections send, and can hold a
 * transaction's COMMIT so the transaction keeps its row locks.
 */
function recordingPool() {
  const config = TEST_CONFIG as { host: string; port: number; database: string; user: string; password: string };
  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    max: 4,
  });
  const state = {
    recording: false,
    statements: [] as string[],
    commitHold: undefined as { held: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined,
  };
  pool.on('connect', client => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const first = args[0] as string | { text?: string };
      const text = typeof first === 'string' ? first : (first?.text ?? '');
      if (state.recording) state.statements.push(text.trim().split(/\s+/).slice(0, 2).join(' '));
      const hold = state.commitHold;
      if (hold && /^COMMIT\b/i.test(text.trim())) {
        state.commitHold = undefined;
        hold.held.resolve();
        return hold.release.promise.then(() => query(...args));
      }
      return query(...args);
    };
  });
  const record = async <T>(work: () => Promise<T>) => {
    state.statements = [];
    state.recording = true;
    try {
      await work();
    } finally {
      state.recording = false;
    }
    return state.statements;
  };
  const holdNextCommit = () => {
    const hold = { held: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    state.commitHold = hold;
    return hold;
  };
  return { pool, record, holdNextCommit };
}

describe('PostgreSQL buffering-flag and pending-token writes', () => {
  const stores: PostgresStore[] = [];
  let writer: ReturnType<typeof recordingPool>;
  let roller: ReturnType<typeof recordingPool>;
  let memory: MemoryStorage;
  let rollerMemory: MemoryStorage;

  const storeOn = async (pool: Pool) => {
    const store = new PostgresStore({ id: `${schemaName}-${stores.length}`, pool, schemaName });
    stores.push(store);
    await store.init();
    return (await store.getStore('memory'))!;
  };

  beforeAll(async () => {
    writer = recordingPool();
    roller = recordingPool();
    memory = await storeOn(writer.pool);
    rollerMemory = await storeOn(roller.pool);
  });

  afterAll(async () => {
    await Promise.all(stores.map(store => store.close().catch(() => {})));
    const pool = recordingPool().pool;
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.end();
    await Promise.all([writer.pool.end().catch(() => {}), roller.pool.end().catch(() => {})]);
  });

  /** Waits until `count` statements are blocked on a lock in the test schema. */
  const waitForLockWaiters = (count: number) =>
    vi.waitFor(
      async () => {
        const { rows } = await roller.pool.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`,
          [`%${schemaName}%`],
        );
        expect(rows[0].n).toBeGreaterThanOrEqual(count);
      },
      { timeout: 5_000, interval: 20 },
    );

  const newRecord = () =>
    memory.initializeObservationalMemory({
      threadId: `t-${randomUUID()}`,
      resourceId: 'flag-live-resource',
      scope: 'thread',
      config: {},
    });

  it('writes a live record in one statement, without a transaction', async () => {
    const record = await newRecord();

    const flag = await writer.record(() => memory.setBufferingObservationFlag(record.id, true, 1_234));
    const pending = await writer.record(() => memory.setPendingMessageTokens(record.id, 567));
    const clear = await writer.record(() => memory.setBufferingObservationFlag(record.id, false));

    expect(flag).toEqual(['UPDATE "' + schemaName + '"."mastra_observational_memory"']);
    expect(pending).toEqual(flag);
    expect(clear).toEqual(flag);
    const stored = (await memory.getObservationalMemory(record.threadId!, record.resourceId))!;
    expect(stored).toMatchObject({
      isBufferingObservation: false,
      lastBufferedAtTokens: 1_234,
      pendingMessageTokens: 567,
    });
  });

  it('waits for a rollover holding the record, then writes the new head and leaves the old row as it was', async () => {
    const old = await newRecord();
    const hold = roller.holdNextCommit();
    const rollover = rollerMemory.createReflectionGeneration({
      currentRecord: old,
      reflection: '- reflected',
      tokenCount: 1,
    });
    let writes: Promise<string[]> | undefined;
    try {
      // The rollover has retired the old row and inserted the head, and holds both until it commits.
      await hold.held.promise;
      writes = writer.record(() =>
        Promise.all([
          memory.setBufferingObservationFlag(old.id, true, 2_000),
          memory.setPendingMessageTokens(old.id, 890),
        ]),
      );
      // Both writes reach the database and wait on the rollover's row lock.
      await waitForLockWaiters(2);
    } finally {
      hold.release.resolve();
      await Promise.allSettled([rollover, writes]);
    }
    const head = await rollover;
    const statements = await writes!;

    const history = await memory.getObservationalMemoryHistory(old.threadId!, old.resourceId, 10);
    const stored = Object.fromEntries(history.map(row => [row.id, row]));
    expect(stored[head.id]).toMatchObject({
      supersededBy: null,
      isBufferingObservation: true,
      lastBufferedAtTokens: 2_000,
      pendingMessageTokens: 890,
    });
    expect(stored[old.id]).toMatchObject({
      supersededBy: head.id,
      isBufferingObservation: false,
      lastBufferedAtTokens: 0,
      pendingMessageTokens: 0,
    });
    // Each write first tries the live row (no match once the rollover commits), then redirects under a lock.
    expect(statements.filter(s => s.startsWith('BEGIN')).length).toBe(2);
  });
});
