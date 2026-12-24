import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';
import { KnowledgePG } from './index';

/**
 * Marking a sequence and moving one of its pages take page locks in one order: the parent page
 * before its children. A holder transaction keeps the parent locked while both writers queue on
 * it, mark first, so the order they get it is fixed rather than timed. If a move locked its own
 * page before the parent, the mark would then wait on that page while the move waits on the
 * parent, and Postgres would abort one of them as a deadlock.
 */
const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_sequence_lock_order_test';
const provenance = { author: 'agent:test' };

const pool = new Pool({ connectionString });
const holderPool = new Pool({ connectionString });
const observerPool = new Pool({ connectionString, max: 1 });
const store = new KnowledgePG({ pool, schemaName });
const holder = new KnowledgePG({ pool: holderPool, schemaName });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { opened, open };
}

/** Waits until `sessions` sessions of this database wait on a lock (a later waiter queues behind the first). */
async function waitForLockWaiters(sessions: number): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const { rows } = await observerPool.query(
      `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`,
      [`%${schemaName}%`],
    );
    if (Number(rows[0].n) >= sessions) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`fewer than ${sessions} sessions wait on a lock`);
}

/** Locks `pageId` in its own transaction until released. */
async function holdPage(pageId: string) {
  const locked = gate();
  const release = gate();
  const done = holder.transaction(async tx => {
    await tx.lockPages([pageId]);
    locked.open();
    await release.opened;
  });
  // A holder that fails to lock rejects here instead of leaving the test waiting.
  await Promise.race([locked.opened, done]);
  return { release: release.open, done };
}

describe('PG sequence page lock order', () => {
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.query(`CREATE SCHEMA "${schemaName}"`);
    await store.init();
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await Promise.all([pool.end(), holderPool.end(), observerPool.end()]);
  });

  it('moves a page under another while a merge of the two runs, without a deadlock', async () => {
    const scope = (
      await store.materializeScope({ address: 'team:merge', declaration: 'team:$t', name: 'T', provenance })
    ).scope;
    const a = await store.createPage({ parentId: scope.id, name: 'A', provenance });
    const b = await store.createPage({ parentId: scope.id, name: 'B', provenance });
    // The move goes under the page with the higher id; the merge locks the lower id first.
    const [low, high] = [a, b].sort((x, y) => (x.id < y.id ? -1 : 1));

    const held = await holdPage(high!.id);
    const writers: Promise<unknown>[] = [];
    try {
      writers.push(store.movePage({ id: low!.id, parentId: high!.id, expectedVersion: low!.version, provenance }));
      await waitForLockWaiters(1);
      writers.push(
        store.mergePages({ sourceId: low!.id, sourceVersion: low!.version, targetId: high!.id, provenance }),
      );
      await waitForLockWaiters(2);
    } finally {
      // Released on a failed wait too, so the writers settle and the holder's transaction ends.
      held.release();
      await held.done;
    }
    const results = await Promise.allSettled(writers);

    // One of them may find the other's change and refuse it, but neither dies as a deadlock.
    for (const result of results) {
      if (result.status === 'rejected') expect(String(result.reason)).not.toMatch(/deadlock/i);
    }
    expect(results.some(result => result.status === 'fulfilled')).toBe(true);
  });

  for (const orderBy of ['timeline', 'position'] as const) {
    it(`marks a ${orderBy} sequence while one of its pages is reordered, without a deadlock`, async () => {
      const scope = (
        await store.materializeScope({ address: `team:${orderBy}`, declaration: 'team:$t', name: 'T', provenance })
      ).scope;
      const list = await store.createPage({ parentId: scope.id, name: 'Plan', provenance });
      const first = await store.createPage({ parentId: list.id, name: 'First', provenance });
      const second = await store.createPage({ parentId: list.id, name: 'Second', provenance });

      const held = await holdPage(list.id);
      const writers: Promise<unknown>[] = [];
      try {
        writers.push(store.sequences!.markSequence({ pageId: list.id, orderBy }));
        await waitForLockWaiters(1);
        writers.push(
          store.movePage({
            id: second.id,
            parentId: list.id,
            position: `${first.position}i`,
            expectedVersion: second.version,
            provenance,
          }),
        );
        await waitForLockWaiters(2);
      } finally {
        held.release();
        await held.done;
      }
      const [marked, moved] = await Promise.allSettled(writers);

      expect(marked).toMatchObject({ status: 'fulfilled', value: { status: 'created' } });
      expect(moved).toMatchObject({ status: 'fulfilled' });
      const items = (await store.sequences!.listItems({ sequenceId: list.id, read: 'all', limit: 10 })).items;
      const children = (await store.listChildPages({ parentId: list.id, read: 'all', limit: 10 })).pages;
      expect(items.map(i => i.pageId).sort()).toEqual(children.map(c => c.id).sort());
      if (orderBy === 'position') {
        for (const child of children) expect(items.find(i => i.pageId === child.id)!.position).toBe(child.position);
      }
    });
  }
});
