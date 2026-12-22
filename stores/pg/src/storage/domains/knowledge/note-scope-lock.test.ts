import { KnowledgeNotFoundError, createKnowledgeUlid } from '@mastra/core/storage';
import type { KnowledgeStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * A note racing the deletion of the page or scope it attaches to. Each writer runs on its own pool,
 * and a test lets the first one commit only once Postgres reports the second waiting on it, so the
 * interleaving is fixed rather than timed.
 */
const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_note_scope_lock_test';
/** Each writer pool names its sessions, so a test can wait for one writer to block on the other. */
const STORE = `${schemaName}:store`;
const OTHER = `${schemaName}:other`;
const pool = new Pool({ connectionString, application_name: STORE });
const otherPool = new Pool({ connectionString, application_name: OTHER });
const observer = new Pool({ connectionString, max: 1 });
/** Reads outside the writers' pools, so a check inside a held transaction never waits for one of them. */
const reader = new Pool({ connectionString, max: 4 });
const store = new KnowledgePG({ pool, schemaName });
const other = new KnowledgePG({ pool: otherPool, schemaName });
const provenance = { author: 'alex' };

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schemaName}`);
  await store.init();
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await Promise.all([pool.end(), otherPool.end(), observer.end(), reader.end()]);
});

let n = 0;
async function scope() {
  const { scope } = await store.materializeScope({
    address: `org:s${++n}`,
    declaration: 'org:$orgId',
    name: `Scope ${n}`,
    provenance,
  });
  return scope;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { opened, open };
}

/** Waits until a session of the `waiter` pool is blocked by a session of the `holder` pool. */
async function waitForLockWait(waiter: string, holder: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    const { rows } = await observer.query(
      `SELECT count(*) AS n FROM pg_stat_activity w
       JOIN pg_stat_activity h ON h.pid = ANY(pg_blocking_pids(w.pid))
       WHERE w.datname = current_database() AND w.application_name = $1 AND h.application_name = $2`,
      [waiter, holder],
    );
    if (Number(rows[0].n) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`no ${waiter} session waited on a lock ${holder} holds`);
}

/** Holds a transaction on `store` open after `work` until the returned gate opens. */
async function held(on: KnowledgePG, work: (tx: KnowledgeStorage) => Promise<unknown>) {
  const release = gate();
  const reached = gate();
  const done = on.transaction(async tx => {
    await work(tx);
    reached.open();
    await release.opened;
  });
  await reached.opened;
  return { release: release.open, done };
}

/**
 * Lets the held transaction commit once the competing write waits on it, and always releases it,
 * so a failed wait never leaves the transaction open.
 */
async function commitWhenBlocked(
  holding: Awaited<ReturnType<typeof held>>,
  pending: Promise<unknown>,
  waiter: string,
  holder: string,
) {
  try {
    await waitForLockWait(waiter, holder);
  } finally {
    holding.release();
    await Promise.allSettled([holding.done, pending]);
  }
  await holding.done;
}

const liveNotes = async (pageId: string) =>
  (await store.listNotes({ pageId, read: 'all' })).notes.filter(note => !note.deletedAt);

const stampedWith = async (scopeId: string) =>
  Number(
    (
      await reader.query(
        `SELECT count(*) AS n FROM ${schemaName}.mastra_knowledge_note_stamps s
         JOIN ${schemaName}.mastra_knowledge_notes n ON n."id" = s."noteId" AND n."deletedAt" IS NULL
         WHERE s."scopeId" = $1`,
        [scopeId],
      )
    ).rows[0].n,
  );

/** What a host deleting an unused scope does: lock it, confirm nothing uses it, then retire it. */
async function retireUnused(tx: KnowledgeStorage, id: string) {
  const [locked] = await tx.lockPages([id]);
  const notes = await tx.listNotes({ pageId: id, read: 'all' });
  if (notes.notes.some(note => !note.deletedAt) || (await stampedWith(id)) > 0) return 'in use';
  await tx.retireScope({ id, expectedVersion: locked!.version, deletedBy: 'host' });
  return 'retired';
}

describe('notes racing the deletion of their page or stamp scope', () => {
  it('refuses a note on a scope retired while the note was being written', async () => {
    const target = await scope();
    const stamp = await scope();
    const retiring = await held(store, tx => retireUnused(tx, target.id));
    const note = other.addNote({ pageId: target.id, text: 'late', stampScopeIds: [stamp.id], provenance });
    const outcome = note.then(
      () => 'saved',
      error => error,
    );
    await commitWhenBlocked(retiring, outcome, OTHER, STORE);
    expect(await outcome).toBeInstanceOf(KnowledgeNotFoundError);
    expect(await liveNotes(target.id)).toEqual([]);
  });

  it('refuses a note stamped with a scope retired while the note was being written', async () => {
    const page = await scope();
    const target = await scope();
    const retiring = await held(store, tx => retireUnused(tx, target.id));
    const outcome = other
      .addNote({ pageId: page.id, text: 'late', stampScopeIds: [page.id, target.id], provenance })
      .then(
        () => 'saved',
        error => error,
      );
    await commitWhenBlocked(retiring, outcome, OTHER, STORE);
    expect(await outcome).toBeInstanceOf(KnowledgeNotFoundError);
    expect(await liveNotes(page.id)).toEqual([]);
  });

  it('keeps the scope when a note committed first, on it or stamped with it', async () => {
    for (const onScope of [true, false]) {
      const page = await scope();
      const target = await scope();
      const writing = await held(other, tx =>
        tx.addNote({
          pageId: onScope ? target.id : page.id,
          text: 'first',
          stampScopeIds: onScope ? [page.id] : [target.id],
          provenance,
        }),
      );
      const retire = store.transaction(tx => retireUnused(tx, target.id));
      await commitWhenBlocked(writing, retire, STORE, OTHER);
      expect(await retire).toBe('in use');
      expect((await store.getScopesByAddress([target.address!]))[0]?.deletedAt).toBeFalsy();
    }
  });

  it('refuses a restamp onto a scope retired while it was written', async () => {
    const page = await scope();
    const target = await scope();
    const note = await store.addNote({ pageId: page.id, text: 'moving', stampScopeIds: [page.id], provenance });
    const retiring = await held(store, tx => retireUnused(tx, target.id));
    const outcome = other
      .restampNote({ id: note.id, expectedVersion: note.version, stampScopeIds: [target.id], provenance })
      .then(
        () => 'saved',
        error => error,
      );
    await commitWhenBlocked(retiring, outcome, OTHER, STORE);
    expect(await outcome).toBeInstanceOf(KnowledgeNotFoundError);
    expect(await stampedWith(target.id)).toBe(0);
  });

  it('refuses a batched note on a page deleted while the batch was written', async () => {
    const root = await scope();
    const page = await store.createPage({ parentId: root.id, name: 'Doomed', provenance });
    const deleting = await held(store, tx =>
      tx.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' }),
    );
    const outcome = other
      .applyPageWrites({
        writes: [
          {
            op: 'add-note',
            id: createKnowledgeUlid(),
            pageId: page.id,
            scopeId: root.id,
            text: 'late',
            stampScopeIds: [root.id],
            mentions: [],
            provenance,
          },
        ],
      })
      .then(
        () => 'saved',
        error => error,
      );
    await commitWhenBlocked(deleting, outcome, OTHER, STORE);
    expect(await outcome).toBeInstanceOf(KnowledgeNotFoundError);
    expect(await liveNotes(page.id)).toEqual([]);
  });

  it('lands a note on a page moved while it was written', async () => {
    const from = await scope();
    const to = await scope();
    const page = await store.createPage({ parentId: from.id, name: 'Moving', provenance });
    const moving = await held(store, tx =>
      tx.movePage({ id: page.id, expectedVersion: page.version, parentId: to.id, provenance }),
    );
    const note = other.addNote({ pageId: page.id, text: 'kept', stampScopeIds: [to.id], provenance });
    await commitWhenBlocked(moving, note, OTHER, STORE);
    await note;
    expect((await liveNotes(page.id)).map(note => note.text)).toEqual(['kept']);
  });

  it('never deadlocks writers stamping the same scopes in opposite orders', async () => {
    const page = await scope();
    const a = await scope();
    const b = await scope();
    const writes = Array.from({ length: 20 }, (_, i) =>
      (i % 2 ? store : other).addNote({
        pageId: page.id,
        text: `note ${i}`,
        stampScopeIds: i % 2 ? [a.id, b.id] : [b.id, a.id],
        provenance,
      }),
    );
    const deleters = [a, b].map(target => store.transaction(tx => retireUnused(tx, target.id)));
    const results = await Promise.allSettled([...writes, ...deleters]);
    const failures = results.flatMap(result => (result.status === 'rejected' ? [result.reason] : []));
    // A note may lose the race to a retired scope, but never with a deadlock or a hidden save.
    expect(failures.filter(error => !(error instanceof KnowledgeNotFoundError))).toEqual([]);
    for (const target of [a, b]) {
      const [live] = await store.getScopesByAddress([target.address!]);
      if (!live || live.deletedAt) expect(await stampedWith(target.id)).toBe(0);
    }
  });

  it('refuses a note on a page a batch deletes while the note is written', async () => {
    const root = await scope();
    const page = await store.createPage({ parentId: root.id, name: 'Batched', provenance });
    const deleting = await held(store, tx =>
      tx.applyPageWrites({
        writes: [{ op: 'delete', id: page.id, scopeId: root.id, expectedVersion: page.version, deletedBy: 'host' }],
      }),
    );
    const outcome = other.addNote({ pageId: page.id, text: 'late', stampScopeIds: [root.id], provenance }).then(
      () => 'saved',
      error => error,
    );
    await commitWhenBlocked(deleting, outcome, OTHER, STORE);
    expect(await outcome).toBeInstanceOf(KnowledgeNotFoundError);
    expect(await liveNotes(page.id)).toEqual([]);
  });

  it('refuses a note on the page a merge folds away while the note is written', async () => {
    const root = await scope();
    const source = await store.createPage({ parentId: root.id, name: 'Source', provenance });
    const target = await store.createPage({ parentId: root.id, name: 'Target', provenance });
    const merging = await held(store, tx =>
      tx.mergePages({ sourceId: source.id, sourceVersion: source.version, targetId: target.id, provenance }),
    );
    const outcome = other.addNote({ pageId: source.id, text: 'late', stampScopeIds: [root.id], provenance }).then(
      () => 'saved',
      error => error,
    );
    await commitWhenBlocked(merging, outcome, OTHER, STORE);
    expect(await outcome).toBeInstanceOf(KnowledgeNotFoundError);
  });
});
