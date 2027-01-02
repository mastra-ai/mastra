import { Knowledge, KnowledgeImporter, knowledgeImporterFlushDigest } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import { KnowledgeConflictError } from '@mastra/core/storage';
import { Client, Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_importer_flush_statements_test';
const pool = new Pool({ connectionString });
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
});

class Notes extends KnowledgeImporter({ id: 'notes', label: 'Notes' }) {
  async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
}

/** n pages under one root, every fourth the parent of the next three, each linking the one before. */
const pages = (n: number, tag: string, body = 'body'): KnowledgeImporterOp[] =>
  Array.from({ length: n }, (_, i) => ({
    op: 'upsert',
    item: {
      sourceId: `${tag}-${i}`,
      title: `${tag} page ${i}`,
      body: `${body} ${i}`,
      parent: i % 4 ? `${tag}-${i - (i % 4)}` : 'root',
      links: i ? [{ sourceId: `${tag}-${i - 1}` }] : [],
    },
  }));

/**
 * n pages by path under a folder named for `tag`, every fourth the parent of the next three, each
 * linking the one before. Children first sends each group's children before its parent: they make
 * the parent's folder, which the parent then takes over in the same flush.
 */
const byPath = (n: number, tag: string, { body = 'body', childrenFirst = false } = {}): KnowledgeImporterOp[] => {
  const ops: KnowledgeImporterOp[] = Array.from({ length: n }, (_, i) => ({
    op: 'upsert',
    item: {
      sourceId: `${tag}-${i}`,
      title: `${tag} page ${i}`,
      body: `${body} ${i}`,
      path: i % 4 ? [tag, `${i - (i % 4)}`, `${i}`] : [tag, `${i}`],
      links: i ? [{ sourceId: `${tag}-${i - 1}` }] : [],
    },
  }));
  if (!childrenFirst) return ops;
  const groups = Array.from({ length: Math.ceil(n / 4) }, (_, g) => ops.slice(g * 4, g * 4 + 4));
  return groups.flatMap(([parent, ...children]) => [...children, parent!]);
};

// Each structural transaction adds one query for the per-instance structural lock key.
describe('importer flush statements (PostgreSQL, as Platform runs it)', () => {
  it('saves 5, 20 or 40 pages in at most 60 statements, settle slice included', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'flush-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, statements: query.mock.calls.length };
      } finally {
        query.mockRestore();
      }
    };
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
    for (const n of [5, 20, 40]) {
      const created = await flush(pages(n, `c${n}`));
      expect(created.receipt).toMatchObject({ created: n, refused: [], pending: false });
      expect(created.receipt).not.toHaveProperty('fallback');
      // One statement ends waits for a first text, and a run's first flush reports edited pages in another.
      expect(created.statements).toBeLessThanOrEqual(60 + 3);
      const edited = await flush(pages(n, `c${n}`, 'edited'));
      expect(edited.receipt).toMatchObject({ updated: n, refused: [], pending: false });
      expect(edited.statements).toBeLessThanOrEqual(60 + 3);
    }
  });

  it('saves pages with a type and properties in as few statements, however many there are', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    class Tickets extends KnowledgeImporter({
      id: 'tickets',
      label: 'Tickets',
      propertySchemas: {
        ticket: {
          types: {
            other: { propertiesSchema: { type: 'object', properties: { count: { type: 'number' } } } },
            issue: { propertiesSchema: { type: 'object', properties: { count: { type: 'number' } } } },
          },
        },
      },
    }) {
      async import(_: KnowledgeImporterContext<Record<string, never>, never>) {}
    }
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'typed-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Tickets({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        // A slow connection sends its timeouts again, so those would make the count depend on speed.
        const counted = query.mock.calls.filter(([sql]) => !String(sql).startsWith('SET LOCAL statement_timeout'));
        return { receipt, statements: counted.length };
      } finally {
        query.mockRestore();
      }
    };
    /** The first is plain; half the rest name a schema, half only carry properties. */
    const typed = (ops: KnowledgeImporterOp[], count: number) =>
      ops.map((op, i) =>
        op.op === 'upsert' && i
          ? {
              ...op,
              item: { ...op.item, properties: { count }, ...(i % 2 ? { schema: 'ticket', type: 'issue' } : {}) },
            }
          : op,
      ) as KnowledgeImporterOp[];
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
    const taken: number[] = [];
    for (const n of [5, 20, 40]) {
      const created = await flush(typed(pages(n, `c${n}`), 1));
      expect(created.receipt).toMatchObject({ created: n, refused: [], pending: false });
      const edited = await flush(typed(pages(n, `c${n}`, 'edited'), 2));
      expect(edited.receipt).toMatchObject({ updated: n, refused: [], pending: false });
      taken.push(created.statements, edited.statements);
    }
    const batch = (change: boolean): KnowledgeImporterOp[] =>
      Array.from({ length: 200 }, (_, i) => ({
        op: 'upsert',
        item: {
          sourceId: `switch-${i}`,
          title: `Switch ${i}`,
          body: 'same',
          schema: 'ticket',
          type: change ? 'other' : 'issue',
          properties: { count: i },
          ...(change && { rewriteFrom: [{ revision: null, type: 'issue' }] }),
        },
      }));
    expect((await flush(batch(false))).receipt.created).toBe(200);
    const switched = await flush(batch(true));
    expect(switched.receipt).toMatchObject({ updated: 200, refused: [] });
    expect(switched.receipt).not.toHaveProperty('fallback');
    taken.push(switched.statements);
    // Read stored schemas once and keep the definition used (one insert inside a savepoint).
    // Only existing pages can have a wait to end.
    expect(Math.max(...taken), `statements: ${taken.join(', ')}`).toBeLessThanOrEqual(63);
  });

  it('places and fills 5, 40 or 200 pages whose text comes later in as few statements', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'fill-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const run = await host.startRun('b1');
    if (run.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const digest = await knowledgeImporterFlushDigest({ ops });
        const receipt = await host.flush({ runId: run.runId, generation: run.generation, seq: ++seq, digest, ops });
        const counted = query.mock.calls.filter(([sql]) => !String(sql).startsWith('SET LOCAL statement_timeout'));
        return { receipt, statements: counted.length };
      } finally {
        query.mockRestore();
      }
    };
    const counts: Record<string, number[]> = { declared: [], filled: [], mixed: [] };
    const waiting = async (n: number) => {
      const { items } = await host.listBodies!({ runId: run.runId, generation: run.generation });
      expect(items).toHaveLength(n);
      return items;
    };
    const fills = (items: { sourceId: string; ticket: string }[]): KnowledgeImporterOp[] =>
      items.map(({ sourceId, ticket }, i) => ({
        op: 'fillBody',
        ticket,
        body: `Text of ${sourceId}`,
        links: i ? [{ sourceId: items[i - 1]!.sourceId }] : [],
        fingerprint: `v-${sourceId}`,
      }));
    const declares = (n: number, tag: string): KnowledgeImporterOp[] =>
      Array.from({ length: n }, (_, i) => ({
        op: 'declareBody',
        item: { sourceId: `${tag}-${i}`, title: `${tag} page ${i}`, parent: i % 4 ? `${tag}-${i - (i % 4)}` : 'root' },
      }));
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
    for (const n of [5, 40, 200]) {
      const declared = await flush(declares(n, `w${n}`));
      expect(declared.receipt).toMatchObject({ created: n, refused: [] });
      counts.declared!.push(declared.statements);
      const filled = await flush(fills(await waiting(n)));
      expect(filled.receipt).toMatchObject({ bodies: { filled: n, skippedEdited: 0, stale: 0 }, refused: [] });
      expect(filled.receipt).not.toHaveProperty('fallback');
      counts.filled!.push(filled.statements);
      await flush(declares(n, `x${n}`));
      const mixed = await flush([...fills(await waiting(n)), ...pages(n, `y${n}`)]);
      expect(mixed.receipt).toMatchObject({ created: n, bodies: { filled: n }, refused: [] });
      expect(mixed.receipt).not.toHaveProperty('fallback');
      counts.mixed!.push(mixed.statements);
    }
    const taken = JSON.stringify(counts);
    expect(Math.max(...counts.declared!), taken).toBeLessThanOrEqual(70);
    expect(Math.max(...counts.filled!), taken).toBeLessThanOrEqual(70);
    expect(Math.max(...counts.mixed!), taken).toBeLessThanOrEqual(115);
  });

  it("keeps a person's text when they save one of the pages a flush is filling", async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'fill-race', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const run = await host.startRun('b1');
    if (run.status !== 'started') throw new Error('run did not start');
    const flush = async (seq: number, ops: KnowledgeImporterOp[]) =>
      host.flush({
        runId: run.runId,
        generation: run.generation,
        seq,
        digest: await knowledgeImporterFlushDigest({ ops }),
        ops,
      });
    await flush(
      1,
      Array.from({ length: 40 }, (_, i) => ({ op: 'declareBody', item: { sourceId: `p${i}`, title: `Page ${i}` } })),
    );
    const { items } = await host.listBodies!({ runId: run.runId, generation: run.generation });
    const store = await knowledge.getStorage();
    const [scope] = await store.getScopesByAddress(['docs:acme']);
    const pageOf = async (sourceId: string) =>
      (await store.getPageByPath({ scopeId: scope!.id, path: ['site', sourceId], read: 'all' }))!;
    const page = await pageOf('p7');

    let commit!: () => void;
    const held = new Promise<void>(resolve => (commit = resolve));
    let saved!: () => void;
    const wrote = new Promise<void>(resolve => (saved = resolve));
    const person = store.transaction(async tx => {
      await tx.updatePage({
        id: page.id,
        expectedVersion: page.version,
        body: 'Written by Ada.',
        provenance: { author: 'user:ada' },
      });
      saved();
      await held;
    });
    await wrote;
    const filling = flush(
      2,
      items.map(({ sourceId, ticket }) => ({ op: 'fillBody', ticket, body: `Text of ${sourceId}` })),
    );
    await vi.waitFor(async () => {
      const { rows } = await pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'`,
        [schemaName],
      );
      expect(rows.length).toBeGreaterThan(0);
    });
    commit();
    await person;
    const receipt = await filling;
    expect(receipt).toMatchObject({ bodies: { filled: 39, skippedEdited: 1, stale: 0 }, refused: [] });
    expect(receipt).not.toHaveProperty('fallback');
    expect((await pageOf('p7')).body).toBe('Written by Ada.');
    expect((await pageOf('p8')).body).toBe('Text of p8');
  });

  it("checks again before it retries a refused fill, so a person's save in between stays", async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'fill-again', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const run = await host.startRun('b1');
    if (run.status !== 'started') throw new Error('run did not start');
    const flush = async (seq: number, ops: KnowledgeImporterOp[]) =>
      host.flush({
        runId: run.runId,
        generation: run.generation,
        seq,
        digest: await knowledgeImporterFlushDigest({ ops }),
        ops,
      });
    await flush(1, [{ op: 'declareBody', item: { sourceId: 'a', title: 'A' } }]);
    const { items } = await host.listBodies!({ runId: run.runId, generation: run.generation });
    const store = await knowledge.getStorage();
    const [scope] = await store.getScopesByAddress(['docs:acme']);
    const page = async () => (await store.getPageByPath({ scopeId: scope!.id, path: ['site', 'a'], read: 'all' }))!;

    const importers = Object.getPrototypeOf(store.importers) as {
      writeNodes: unknown;
      saveNode: (...args: unknown[]) => Promise<void>;
    };
    const stores = Object.getPrototypeOf(store) as { lockStructure: () => Promise<void> };
    const { writeNodes, saveNode } = importers;
    const { lockStructure } = stores;
    let refused = false;
    let saved = false;
    // Without batch node writes, pages are filled one by one.
    importers.writeNodes = undefined;
    // The first fill is refused after its check, which rolls it back and releases its locks.
    importers.saveNode = function (...args) {
      if (refused) return saveNode.apply(this, args);
      refused = true;
      return Promise.reject(new KnowledgeConflictError('a'));
    };
    // Ada saves before the second fill starts.
    stores.lockStructure = async function (this: unknown) {
      if (refused && !saved) {
        saved = true;
        const { id, version } = await page();
        await store.updatePage({
          id,
          expectedVersion: version,
          body: 'Written by Ada.',
          provenance: { author: 'user:ada' },
        });
      }
      return lockStructure.call(this);
    };
    try {
      const { ticket } = items[0]!;
      const receipt = await flush(2, [
        { op: 'fillBody', ticket, body: 'First.' },
        { op: 'fillBody', ticket, body: 'Second.' },
      ]);
      expect(saved).toBe(true);
      expect(receipt).toMatchObject({
        bodies: { filled: 0, skippedEdited: 1, stale: 0 },
        refused: [{ sourceId: 'a', reason: 'conflict' }],
      });
    } finally {
      Object.assign(importers, { writeNodes, saveNode });
      stores.lockStructure = lockStructure;
    }
    expect((await page()).body).toBe('Written by Ada.');
  });

  it('saves pages whose name more than 99 pages share in as few statements', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'namesake-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const untitled = async (from: number, to: number) => {
      const ops: KnowledgeImporterOp[] = Array.from({ length: to - from }, (_, i) => ({
        op: 'upsert',
        item: { sourceId: `u${from + i}`, title: 'Untitled', body: `body ${from + i}` },
      }));
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, statements: query.mock.calls.length };
      } finally {
        query.mockRestore();
      }
    };
    await untitled(0, 60);
    // This save passes 99 pages of the name; the next starts past it.
    for (const [from, to] of [
      [60, 120],
      [120, 145],
    ] as const) {
      const { receipt, statements } = await untitled(from, to);
      expect(receipt).toMatchObject({ created: to - from, refused: [] });
      expect(receipt).not.toHaveProperty('fallback');
      expect(statements).toBeLessThanOrEqual(60 + 1);
    }
  });

  it('writes 200 or 500 sequence items with two sink reads beside the bulk statements', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'sequence-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    let seq = 0;
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, statements: query.mock.calls.length };
      } finally {
        query.mockRestore();
      }
    };
    const items = (n: number, tag: string): KnowledgeImporterOp[] =>
      Array.from({ length: n }, (_, i) => ({
        op: 'sequenceItem',
        sequence: 'feed',
        sequenceItem: {
          externalId: `${tag}-${i}`,
          occurredAt: new Date(Date.UTC(2026, 10, 29, 10, 0, 0, i)).toISOString(),
          body: `message ${i}`,
        },
      }));
    await flush([{ op: 'upsert', item: { sourceId: 'feed', title: 'Feed', body: '', sequence: {} } }]);
    // The same flush with no items is the host's own cost; the items add only the sequence phase.
    const baseline = (await flush([])).statements;
    // Per sequence the sink adds one node read and one sequence read to the store's bulk upsert,
    // which sequence-batch-writes.test.ts pins at 5 statements for 200 items and 11 for 500; inside
    // the flush's transaction that upsert is a savepoint, which adds SAVEPOINT and RELEASE.
    for (const [n, store] of [
      [200, 5],
      [500, 11],
    ] as const) {
      const written = await flush(items(n, `m${n}`));
      expect(written.receipt).toMatchObject({ refused: [], items: { created: n, refused: 0 } });
      expect(written.statements - baseline).toBe(2 + 2 + store);
    }
  });

  it('settles 5, 20 or 40 children whose parent arrives later in at most 60 statements plus one a move', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const storage = new PostgresStore({
      id: 'settle-statements',
      pool,
      schemaName,
      transactionTimeoutHeadroomMs: 1_000,
    });
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage,
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    const importers = (await knowledge.getStorage()).importers!;
    let seq = 0;
    // Statements from the slice's first read of unsettled nodes to the end of the request.
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      let settleFrom: number | null = null;
      const proto = Object.getPrototypeOf(importers) as typeof importers;
      const listNodes = proto.listNodes;
      const spy = vi
        .spyOn(proto, 'listNodes')
        .mockImplementation(function (this: typeof importers, bindingId, options) {
          if (options?.unsettled && settleFrom === null) settleFrom = query.mock.calls.length;
          return listNodes.call(this, bindingId, options);
        });
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, settle: query.mock.calls.length - (settleFrom ?? query.mock.calls.length) };
      } finally {
        spy.mockRestore();
        query.mockRestore();
      }
    };
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
    for (const n of [5, 20, 40]) {
      const parent = `p${n}`;
      // Children first, each linking its parent and the sibling before it: they wait under the folder.
      await flush(
        Array.from({ length: n }, (_, i) => ({
          op: 'upsert' as const,
          item: {
            sourceId: `${parent}-${String(i).padStart(2, '0')}`,
            title: `${parent} child ${i}`,
            body: `child ${i}`,
            parent,
            links: [{ sourceId: parent }, ...(i ? [{ sourceId: `${parent}-${String(i - 1).padStart(2, '0')}` }] : [])],
          },
        })),
      );
      const arrived = await flush([{ op: 'upsert', item: { sourceId: parent, title: parent, body: parent } }]);
      expect(arrived.receipt).toMatchObject({ created: 1, moved: n, refused: [], pending: false });
      expect(arrived.receipt).not.toHaveProperty('fallback');
      expect(arrived.settle).toBeLessThanOrEqual(60 + 1 + n);
    }
  });

  it('saves 5, 20 or 40 pages by path in at most 60 statements, folders and takeovers included, with no settle moves', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'path-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    const importers = (await knowledge.getStorage()).importers!;
    let seq = 0;
    // The save's statements, up to the settle slice's first read of unsettled nodes, and the slice's.
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      let settleFrom: number | null = null;
      const proto = Object.getPrototypeOf(importers) as typeof importers;
      const listNodes = proto.listNodes;
      const spy = vi
        .spyOn(proto, 'listNodes')
        .mockImplementation(function (this: typeof importers, bindingId, options) {
          if (options?.unsettled && settleFrom === null) settleFrom = query.mock.calls.length;
          return listNodes.call(this, bindingId, options);
        });
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        const all = query.mock.calls.length;
        return { receipt, save: settleFrom ?? all, settle: all - (settleFrom ?? all) };
      } finally {
        spy.mockRestore();
        query.mockRestore();
      }
    };
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root', path: ['root'] } }]);
    for (const n of [5, 20, 40]) {
      for (const childrenFirst of [false, true]) {
        const tag = `${childrenFirst ? 'k' : 'p'}${n}`;
        const created = await flush(byPath(n, tag, { childrenFirst }));
        expect(created.receipt).toMatchObject({ refused: [], moved: 0, pending: false });
        expect(created.receipt).not.toHaveProperty('fallback');
        expect(created.save).toBeLessThanOrEqual(60 + 1);
        expect(created.settle).toBeLessThanOrEqual(60 + 1);
        const edited = await flush(byPath(n, tag, { body: 'edited', childrenFirst }));
        expect(edited.receipt).toMatchObject({ updated: n, refused: [], moved: 0, pending: false });
        expect(edited.receipt).not.toHaveProperty('fallback');
        expect(edited.save).toBeLessThanOrEqual(60 + 1);
        expect(edited.settle).toBeLessThanOrEqual(60 + 1);
      }
    }
  });

  it('takes back 5, 20 or 40 of its own pages in one history read, and keeps text whose history is missing', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'own-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    const importers = (await knowledge.getStorage()).importers!;
    let seq = 0;
    // The save's statements, up to the settle slice's first read of unsettled nodes, and the slice's.
    const flush = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      let settleFrom: number | null = null;
      const proto = Object.getPrototypeOf(importers) as typeof importers;
      const listNodes = proto.listNodes;
      const spy = vi
        .spyOn(proto, 'listNodes')
        .mockImplementation(function (this: typeof importers, bindingId, options) {
          if (options?.unsettled && settleFrom === null) settleFrom = query.mock.calls.length;
          return listNodes.call(this, bindingId, options);
        });
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        const all = query.mock.calls.length;
        return { receipt, save: settleFrom ?? all, settle: all - (settleFrom ?? all) };
      } finally {
        spy.mockRestore();
        query.mockRestore();
      }
    };
    await flush([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root', path: ['root'] } }]);
    const keptNotes = async () =>
      (await pool.query(`SELECT COUNT(*)::int AS n FROM ${schemaName}.mastra_knowledge_notes`)).rows[0].n;
    const leaveOut = (tag: string) =>
      pool.query(`DELETE FROM ${schemaName}.mastra_knowledge_importer_nodes WHERE source_id LIKE '${tag}-%'`);
    const saves: number[] = [];
    for (const n of [5, 20, 40]) {
      await flush(byPath(n, `own${n}`));
      await leaveOut(`own${n}`);
      const included = await flush(byPath(n, `own${n}`, { body: 'new' }));
      expect(included.receipt).toMatchObject({ updated: n, refused: [], moved: 0, pending: false });
      expect(included.receipt).not.toHaveProperty('fallback');
      saves.push(included.save);
    }
    expect(await keptNotes()).toBe(0);
    expect(Math.max(...saves)).toBeLessThanOrEqual(60 + 1);
    expect(saves[2]).toBe(saves[1]);

    await leaveOut('own5');
    await pool.query(`DELETE FROM ${schemaName}.mastra_knowledge_activity`);
    await flush(byPath(5, 'own5', { body: 'newest' }));
    expect(await keptNotes()).toBe(5);
  });

  it('reruns 5, 20 or 40 pages in place by path in at most one statement more than by parent', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new PostgresStore({ id: 'rerun-statements', pool, schemaName, transactionTimeoutHeadroomMs: 1_000 }),
      importers: [new Notes({ id: 'b1', target: 'docs:acme#site' })],
    });
    const host = knowledge.importers!.host;
    const started = await host.startRun('b1');
    if (started.status !== 'started') throw new Error('run did not start');
    const importers = (await knowledge.getStorage()).importers!;
    let seq = 0;
    // The save's statements, up to the settle slice's first read of unsettled nodes.
    const save = async (ops: KnowledgeImporterOp[]) => {
      const query = vi.spyOn(Client.prototype, 'query');
      let settleFrom: number | null = null;
      const proto = Object.getPrototypeOf(importers) as typeof importers;
      const listNodes = proto.listNodes;
      const spy = vi
        .spyOn(proto, 'listNodes')
        .mockImplementation(function (this: typeof importers, bindingId, options) {
          if (options?.unsettled && settleFrom === null) settleFrom = query.mock.calls.length;
          return listNodes.call(this, bindingId, options);
        });
      try {
        const receipt = await host.flush({
          runId: started.runId,
          generation: started.generation,
          seq: ++seq,
          digest: await knowledgeImporterFlushDigest({ ops }),
          ops,
        });
        return { receipt, statements: settleFrom ?? query.mock.calls.length };
      } finally {
        spy.mockRestore();
        query.mockRestore();
      }
    };
    await save([{ op: 'upsert', item: { sourceId: 'root', title: 'Root', body: 'root' } }]);
    const counts: Record<string, number> = {};
    for (const n of [5, 20, 40]) {
      for (const [mode, ops] of [
        ['parent', pages(n, `r${n}`)],
        ['path', byPath(n, `q${n}`)],
      ] as const) {
        await save(ops);
        const rerun = await save(ops);
        expect(rerun.receipt).toMatchObject({ unchanged: n, refused: [], moved: 0, pending: false });
        expect(rerun.receipt).not.toHaveProperty('fallback');
        counts[`${mode} ${n}`] = rerun.statements;
      }
      // By path reads the node of the folder the binding made, which by parent's items name, once per gather read.
      // By path also reads the node of the folder the binding made, which by parent's items name.
      expect(counts[`path ${n}`]).toBeLessThanOrEqual(counts[`parent ${n}`]! + 1);
      // No path, position or note read for a page in place, and no second read when the lock finds
      // every page at the version read, the target page's included: 28 and 29, where reading them
      // cost 38 and 40.
      expect(counts[`parent ${n}`]).toBeLessThanOrEqual(28 + 1);
      expect(counts[`path ${n}`]).toBeLessThanOrEqual(29 + 1);
    }
    console.info('in-place rerun save statements', counts);
  });
});
