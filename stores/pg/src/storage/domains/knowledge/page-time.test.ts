import { KnowledgePageBatchPlacementError } from '@internal/core/knowledge-compat';
import { Knowledge, KnowledgeImporter, knowledgeImporterFlushDigest } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import type { KnowledgePageWrite } from '@mastra/core/storage';
import { createKnowledgeUlid } from '@mastra/core/storage';
import { Client, Pool } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_page_time_test';
const pool = new Pool({ connectionString });
const store = new KnowledgePG({ pool, schemaName });
const provenance = { author: 'alex' };

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schemaName}`);
  await store.init();
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
});

const at = (iso: string) => new Date(iso);

async function channel(address: string) {
  const { scope } = await store.materializeScope({ address, declaration: 'org:$orgId', name: address, provenance });
  const page = await store.createPage({ parentId: scope.id, name: 'channel', key: 'channel', provenance });
  await store.sequences!.markSequence({ pageId: page.id });
  const read = async (window: { since?: Date; until?: Date } = {}) => {
    const { items } = await store.sequences!.listItems({
      sequenceId: page.id,
      read: 'all',
      order: 'asc',
      limit: 50,
      ...window,
    });
    return Promise.all(
      items.map(async item => ({
        name: (await store.getPage({ id: item.pageId!, read: 'all' }))!.name,
        at: item.occurredAt!.toISOString(),
      })),
    );
  };
  return { scope, page, read };
}

describe('KnowledgePG page time on a parent timeline', () => {
  it('sorts a created page at its time, falls back to createdAt, and follows updates', async () => {
    const { page, read } = await channel('org:single');
    const late = await store.createPage({
      parentId: page.id,
      name: 'late',
      occurredAt: at('2024-03-01T00:00:00.000Z'),
      provenance,
    });
    const early = await store.createPage({
      parentId: page.id,
      name: 'early',
      occurredAt: at('2024-01-01T00:00:00.000Z'),
      provenance,
    });
    const plain = await store.createPage({ parentId: page.id, name: 'plain', provenance });
    expect(early.occurredAt?.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(plain.occurredAt).toBeUndefined();
    expect(await read()).toEqual([
      { name: 'early', at: '2024-01-01T00:00:00.000Z' },
      { name: 'late', at: '2024-03-01T00:00:00.000Z' },
      { name: 'plain', at: plain.createdAt.toISOString() },
    ]);
    expect(await read({ since: at('2024-02-01T00:00:00.000Z'), until: at('2024-04-01T00:00:00.000Z') })).toEqual([
      { name: 'late', at: '2024-03-01T00:00:00.000Z' },
    ]);

    // A rename keeps the time; a new time moves the item; null falls back to createdAt.
    const renamed = await store.updatePage({ id: late.id, expectedVersion: late.version, name: 'later', provenance });
    expect(renamed.occurredAt?.toISOString()).toBe('2024-03-01T00:00:00.000Z');
    const moved = await store.updatePage({
      id: early.id,
      expectedVersion: early.version,
      occurredAt: at('2024-05-01T00:00:00.000Z'),
      provenance,
    });
    expect(await read()).toEqual([
      { name: 'later', at: '2024-03-01T00:00:00.000Z' },
      { name: 'early', at: '2024-05-01T00:00:00.000Z' },
      { name: 'plain', at: plain.createdAt.toISOString() },
    ]);
    const cleared = await store.updatePage({
      id: early.id,
      expectedVersion: moved.version,
      occurredAt: null,
      provenance,
    });
    expect(cleared.occurredAt).toBeUndefined();
    expect((await read()).find(item => item.name === 'early')).toEqual({
      name: 'early',
      at: early.createdAt.toISOString(),
    });
  });

  it('refuses a batch that would change its page items, and writes nothing', async () => {
    const { scope, page, read } = await channel('org:batch');
    const elsewhere = await store.createPage({ parentId: scope.id, name: 'elsewhere', key: 'elsewhere', provenance });
    const create = (id: string, parentId: string): KnowledgePageWrite => ({
      op: 'create',
      id,
      scopeId: scope.id,
      parentId,
      key: id.toLowerCase(),
      name: id,
      position: 'a0',
      depth: 2,
      occurredAt: at('2024-02-01T00:00:00.000Z'),
      provenance,
    });
    await expect(
      store.applyPageWrites({ writes: [create('OUT', elsewhere.id), create('IN', page.id)] }),
    ).rejects.toThrow(KnowledgePageBatchPlacementError);
    expect(await store.getPage({ id: 'OUT', read: 'all' })).toBeNull();
    expect(await store.getPage({ id: 'IN', read: 'all' })).toBeNull();
    // Off the timeline a batch writes, time included; moving such a page in is refused too.
    await store.applyPageWrites({ writes: [create('OUT', elsewhere.id)] });
    const out = (await store.getPage({ id: 'OUT', read: 'all' }))!;
    expect(out.occurredAt?.toISOString()).toBe('2024-02-01T00:00:00.000Z');
    await expect(
      store.applyPageWrites({
        writes: [
          {
            op: 'move',
            id: 'OUT',
            fromScopeId: scope.id,
            expectedVersion: out.version,
            parentId: page.id,
            scopeId: scope.id,
            depth: 2,
            position: 'b0',
            provenance,
          },
        ],
      }),
    ).rejects.toThrow(KnowledgePageBatchPlacementError);
    expect((await store.getPage({ id: 'OUT', read: 'all' }))!.parentId).toBe(elsewhere.id);
    expect(await read()).toEqual([]);

    // A child already on the timeline: retiming, moving it out, or deleting it in a batch is refused,
    // and the refused batch logs no activity.
    const child = await store.createPage({
      parentId: page.id,
      name: 'child',
      occurredAt: at('2024-03-01T00:00:00.000Z'),
      provenance,
    });
    const placed = await read();
    const activity = async () =>
      (await pool.query(`SELECT count(*)::int AS n FROM ${schemaName}.mastra_knowledge_activity`)).rows[0].n;
    const logged = await activity();
    const refused: KnowledgePageWrite[] = [
      {
        op: 'update',
        id: child.id,
        scopeId: scope.id,
        expectedVersion: child.version,
        occurredAt: at('2025-01-01T00:00:00.000Z'),
        provenance,
      },
      {
        op: 'move',
        id: child.id,
        fromScopeId: scope.id,
        expectedVersion: child.version,
        parentId: elsewhere.id,
        scopeId: scope.id,
        depth: 2,
        position: 'c0',
        provenance,
      },
      { op: 'delete', id: child.id, scopeId: scope.id, expectedVersion: child.version, deletedBy: 'alex' },
    ];
    for (const write of refused) {
      await expect(store.applyPageWrites({ writes: [write] })).rejects.toThrow(KnowledgePageBatchPlacementError);
    }
    expect(await store.getPage({ id: child.id, read: 'all' })).toMatchObject({
      version: child.version,
      parentId: page.id,
    });
    expect(await read()).toEqual(placed);
    expect(await activity()).toBe(logged);
  });
});

class Chat extends KnowledgeImporter({ id: 'chat', label: 'Chat' }) {
  static ops: KnowledgeImporterOp[] = [];
  async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
    for (const op of Chat.ops) if (op.op === 'upsert') await ctx.items.upsert(op.item);
  }
}

describe('KnowledgePG importer thread pages on the channel timeline', () => {
  it('backfills threads beside their messages, and a rerun changes nothing', async () => {
    const importSchema = 'knowledge_page_time_import_test';
    await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${importSchema}`);
    try {
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: new PostgresStore({ id: 'page-time', pool, schemaName: importSchema }),
        importers: [new Chat({ id: 'b1', target: 'docs:acme#chat' })],
      });
      Chat.ops = [
        { op: 'upsert', item: { sourceId: 'channel', title: 'Channel', body: '', sequence: { orderBy: 'timeline' } } },
        ...['2024-03-01', '2024-01-01', '2024-02-01'].map(
          (day, i): KnowledgeImporterOp => ({
            op: 'upsert',
            item: {
              sourceId: `t${i}`,
              title: `t${i}`,
              body: 'thread',
              parent: 'channel',
              occurredAt: `${day}T00:00:00.000Z`,
            },
          }),
        ),
      ];
      expect(await knowledge.importers!.run('b1')).toMatchObject({ outcome: 'succeeded' });
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      const sequence = (await storage.getPageByPath({ scopeId: scope!.id, path: ['chat', 'channel'], read: 'all' }))!;
      const read = async () => {
        const { items } = await storage.sequences!.listItems({
          sequenceId: sequence.id,
          read: 'all',
          order: 'asc',
          limit: 50,
        });
        return items.map(item => [item.title, item.occurredAt!.toISOString(), item.version]);
      };
      const first = await read();
      expect(first).toEqual([
        ['t1', '2024-01-01T00:00:00.000Z', 1],
        ['t2', '2024-02-01T00:00:00.000Z', 1],
        ['t0', '2024-03-01T00:00:00.000Z', 1],
      ]);
      expect(await knowledge.importers!.run('b1')).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 0, updated: 0 },
      });
      expect(await read()).toEqual(first);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    }
  });
});

describe('KnowledgePG importer flushes of timeline children', () => {
  it('fall back to item by item and land on the timeline; a flush off the timeline stays batched', async () => {
    const importSchema = 'knowledge_page_time_flush_test';
    await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${importSchema}`);
    try {
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: new PostgresStore({ id: 'page-time-flush', pool, schemaName: importSchema }),
        importers: [new Chat({ id: 'b1', target: 'docs:acme#chat' })],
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
      await flush([
        { op: 'upsert', item: { sourceId: 'channel', title: 'Channel', body: '', sequence: { orderBy: 'timeline' } } },
        { op: 'upsert', item: { sourceId: 'folder', title: 'Folder', body: '' } },
      ]);
      const children = (parent: string, n: number): KnowledgeImporterOp[] =>
        Array.from({ length: n }, (_, i) => ({
          op: 'upsert',
          item: {
            sourceId: `${parent}-${n}-${i}`,
            title: `${parent}-${n}-${i}`,
            body: 'thread',
            parent,
            occurredAt: new Date(Date.UTC(2024, 0, n - i)).toISOString(),
          },
        }));
      const cost: Record<string, number> = {};
      for (const n of [5, 20, 40]) {
        const filed = await flush(children('folder', n));
        expect(filed.receipt).toMatchObject({ created: n, refused: [], pending: false });
        expect(filed.receipt).not.toHaveProperty('fallback');
        const timed = await flush(children('channel', n));
        expect(timed.receipt).toMatchObject({
          created: n,
          refused: [],
          pending: false,
          fallback: 'page writes: KnowledgePageBatchPlacementError',
        });
        cost[`folder ${n}`] = filed.statements;
        cost[`channel ${n}`] = timed.statements;
      }
      console.info('flush statements', cost);
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      const sequence = (await storage.getPageByPath({ scopeId: scope!.id, path: ['chat', 'channel'], read: 'all' }))!;
      const { items } = await storage.sequences!.listItems({
        sequenceId: sequence.id,
        read: 'all',
        order: 'asc',
        limit: 100,
      });
      const times = items.map(item => item.occurredAt!.getTime());
      expect(items).toHaveLength(65);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect(items[0]!.occurredAt!.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    }
  });
});

describe('KnowledgePG pages from before page times', () => {
  it('gains the time column on init; older pages keep sorting at createdAt', async () => {
    const { page, read } = await channel('org:upgrade');
    const old = await store.createPage({ parentId: page.id, name: 'old', provenance });
    await pool.query(`ALTER TABLE ${schemaName}.mastra_knowledge_pages DROP COLUMN "occurredAt"`);
    const upgraded = new KnowledgePG({ pool, schemaName });
    await upgraded.init();
    await upgraded.init();
    expect((await upgraded.getPage({ id: old.id, read: 'all' }))!.occurredAt).toBeUndefined();
    await upgraded.createPage({
      parentId: page.id,
      name: 'new',
      occurredAt: at('2020-01-01T00:00:00.000Z'),
      provenance,
    });
    expect(await read()).toEqual([
      { name: 'new', at: '2020-01-01T00:00:00.000Z' },
      { name: 'old', at: old.createdAt.toISOString() },
    ]);
  });
});

async function appendsAfterStandalone(knowledge: Knowledge) {
  const list: KnowledgeImporterOp = {
    op: 'upsert',
    item: { sourceId: 'list', title: 'List', body: '', sequence: { orderBy: 'position' } },
  };
  Chat.ops = [list];
  expect(await knowledge.importers!.run('b1')).toMatchObject({ outcome: 'succeeded' });
  const storage = await knowledge.getStorage();
  const [scope] = await storage.getScopesByAddress(['docs:acme']);
  const sequence = (await storage.getPageByPath({ scopeId: scope!.id, path: ['chat', 'list'], read: 'all' }))!;
  await storage.sequences!.upsertItems({
    sequenceId: sequence.id,
    items: [{ externalId: 'standalone', title: 'Standalone', writtenBy: 'user:alex', resolvedSchema: null }],
  });
  Chat.ops = [list, { op: 'upsert', item: { sourceId: 'x', title: 'x', body: 'x', parent: 'list' } }];
  expect(await knowledge.importers!.run('b1')).toMatchObject({ outcome: 'succeeded' });
  const { items } = await storage.sequences!.listItems({ sequenceId: sequence.id, read: 'all', limit: 10 });
  expect(items.map(item => item.title)).toEqual(['Standalone', 'x']);
  expect(new Set(items.map(item => item.position)).size).toBe(2);
}

async function rollsBackFailedBatch() {
  const { page, read } = await channel('org:failed-batch');
  const a = await store.createPage({
    parentId: page.id,
    name: 'a',
    occurredAt: at('2020-01-02T00:00:00.000Z'),
    provenance,
  });
  const b = await store.createPage({ parentId: page.id, name: 'b', provenance });
  const before = await read();
  await expect(
    store.applyPageWrites({
      writes: [
        {
          op: 'update',
          scopeId: a.scopeId,
          id: a.id,
          expectedVersion: a.version,
          occurredAt: at('2024-01-01T00:00:00.000Z'),
          provenance,
        },
        { op: 'update', scopeId: b.scopeId, id: b.id, expectedVersion: b.version + 5, name: 'stale', provenance },
      ],
    }),
  ).rejects.toThrow();
  expect((await store.getPage({ id: a.id, read: 'all' }))!.occurredAt?.toISOString()).toBe('2020-01-02T00:00:00.000Z');
  expect(await read()).toEqual(before);
}

describe('KnowledgePG importer children of a position sequence', () => {
  it('appends a child after a standalone item', async () => {
    const importSchema = 'knowledge_page_time_position_test';
    await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${importSchema}`);
    try {
      await appendsAfterStandalone(
        new Knowledge({
          scopes: { 'docs:$orgId': {} },
          storage: new PostgresStore({ id: 'page-time-position', pool, schemaName: importSchema }),
          importers: [new Chat({ id: 'b1', target: 'docs:acme#chat' })],
        }),
      );
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    }
  });
});

describe('KnowledgePG a failed page batch', () => {
  it('leaves page times and timeline items as they were', rollsBackFailedBatch);
});

describe('KnowledgePG pages on a schema from before page times, without init', () => {
  it('writes pages singly and in batches, and places them at createdAt', async () => {
    const oldSchema = 'knowledge_page_time_pre_upgrade';
    await pool.query(`DROP SCHEMA IF EXISTS ${oldSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${oldSchema}`);
    try {
      await new KnowledgePG({ pool, schemaName: oldSchema }).init();
      await pool.query(`ALTER TABLE ${oldSchema}.mastra_knowledge_pages DROP COLUMN "occurredAt"`);
      // Opened as an app with initialization disabled would: no init, so no new column.
      const old = new KnowledgePG({ pool, schemaName: oldSchema });
      const { scope } = await old.materializeScope({
        address: 'org:old',
        declaration: 'org:$orgId',
        name: 'old',
        provenance,
      });
      const channelPage = await old.createPage({ parentId: scope.id, name: 'channel', key: 'channel', provenance });
      await old.sequences!.markSequence({ pageId: channelPage.id });
      const plain = await old.createPage({ parentId: channelPage.id, name: 'plain', provenance });
      const timed = await old.createPage({
        parentId: channelPage.id,
        name: 'timed',
        occurredAt: at('2020-01-01T00:00:00.000Z'),
        provenance,
      });
      expect(timed.occurredAt).toBeUndefined();
      const renamed = await old.updatePage({
        id: plain.id,
        expectedVersion: plain.version,
        name: 'renamed',
        occurredAt: at('2021-01-01T00:00:00.000Z'),
        provenance,
      });
      expect(renamed.occurredAt).toBeUndefined();
      // Batches write under a plain page: a batch doesn't place timeline children.
      const folder = await old.createPage({ parentId: scope.id, name: 'folder', key: 'folder', provenance });
      const filed = await old.createPage({
        parentId: folder.id,
        name: 'filed',
        occurredAt: at('2020-01-01T00:00:00.000Z'),
        provenance,
      });
      await old.applyPageWrites({
        writes: [
          {
            op: 'create',
            scopeId: scope.id,
            id: 'batched',
            parentId: folder.id,
            name: 'batched',
            position: 'zz',
            depth: 2,
            occurredAt: at('2019-01-01T00:00:00.000Z'),
            provenance,
          },
          {
            op: 'update',
            scopeId: scope.id,
            id: filed.id,
            expectedVersion: filed.version,
            name: 'filed2',
            occurredAt: null,
            provenance,
          },
        ],
      });
      const batched = (await old.getPage({ id: 'batched', read: 'all' }))!;
      expect(batched.occurredAt).toBeUndefined();
      expect((await old.getPage({ id: filed.id, read: 'all' }))!.name).toBe('filed2');
      const { items } = await old.sequences!.listItems({
        sequenceId: channelPage.id,
        read: 'all',
        order: 'asc',
        limit: 10,
      });
      expect(items.map(item => [item.title, item.occurredAt!.toISOString()]).sort()).toEqual(
        [
          ['renamed', renamed.createdAt.toISOString()],
          ['timed', timed.createdAt.toISOString()],
        ].sort(),
      );

      // A batch is a fresh store's first write.
      const fresh = new KnowledgePG({ pool, schemaName: oldSchema });
      const before = (await fresh.getPage({ id: 'batched', read: 'all' }))!;
      await fresh.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: before.id,
            expectedVersion: before.version,
            name: 'batched2',
            occurredAt: at('2016-01-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });
      const rewritten = (await fresh.getPage({ id: 'batched', read: 'all' }))!;
      expect([rewritten.name, rewritten.occurredAt]).toEqual(['batched2', undefined]);

      // Init run later adds the column; the open store writes times from then on.
      await new KnowledgePG({ pool, schemaName: oldSchema }).init();
      const current = (await old.getPage({ id: 'batched', read: 'all' }))!;
      const retimed = await old.updatePage({
        id: current.id,
        expectedVersion: current.version,
        occurredAt: at('2018-01-01T00:00:00.000Z'),
        provenance,
      });
      expect(retimed.occurredAt).toEqual(at('2018-01-01T00:00:00.000Z'));
      const refiled = (await old.getPage({ id: filed.id, read: 'all' }))!;
      await old.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: refiled.id,
            expectedVersion: refiled.version,
            occurredAt: at('2017-01-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });
      expect((await old.getPage({ id: filed.id, read: 'all' }))!.occurredAt).toEqual(at('2017-01-01T00:00:00.000Z'));
      const { items: after } = await old.sequences!.listItems({
        sequenceId: channelPage.id,
        read: 'all',
        order: 'asc',
        limit: 10,
      });
      expect(after.find(item => item.pageId === renamed.id)!.occurredAt).toEqual(renamed.createdAt);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${oldSchema} CASCADE`);
    }
  });
});

describe('KnowledgePG a store opened on a schema from before page times, then initialized', () => {
  it('stores the time of a batch that is the first write after init', async () => {
    const lateSchema = 'knowledge_page_time_late_init';
    await pool.query(`DROP SCHEMA IF EXISTS ${lateSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${lateSchema}`);
    try {
      await new KnowledgePG({ pool, schemaName: lateSchema }).init();
      await pool.query(`ALTER TABLE ${lateSchema}.mastra_knowledge_pages DROP COLUMN "occurredAt"`);
      const old = new KnowledgePG({ pool, schemaName: lateSchema });
      const other = new KnowledgePG({ pool, schemaName: lateSchema });
      const { scope } = await old.materializeScope({
        address: 'org:late',
        declaration: 'org:$orgId',
        name: 'late',
        provenance,
      });
      // Writes on the old schema: the store learns the column is missing.
      const a = await old.createPage({
        parentId: scope.id,
        name: 'a',
        occurredAt: at('2020-01-01T00:00:00.000Z'),
        provenance,
      });
      const b = await other.createPage({
        parentId: scope.id,
        name: 'b',
        occurredAt: at('2020-01-01T00:00:00.000Z'),
        provenance,
      });
      expect([a.occurredAt, b.occurredAt]).toEqual([undefined, undefined]);
      await old.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: a.id,
            expectedVersion: a.version,
            name: 'a1',
            occurredAt: at('2020-02-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });

      // A third store learns it from a batch alone.
      const third = new KnowledgePG({ pool, schemaName: lateSchema });
      const a2 = (await third.getPage({ id: a.id, read: 'all' }))!;
      await third.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: a.id,
            expectedVersion: a2.version,
            name: 'a2',
            occurredAt: at('2020-03-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });

      // Init on this store, and init by another store, each followed by a timed batch as the first write.
      await old.init();
      const a1 = (await old.getPage({ id: a.id, read: 'all' }))!;
      await old.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: a.id,
            expectedVersion: a1.version,
            occurredAt: at('2021-01-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });
      expect((await old.getPage({ id: a.id, read: 'all' }))!.occurredAt).toEqual(at('2021-01-01T00:00:00.000Z'));
      await other.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: b.id,
            expectedVersion: b.version,
            occurredAt: at('2022-01-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });
      expect((await other.getPage({ id: b.id, read: 'all' }))!.occurredAt).toEqual(at('2022-01-01T00:00:00.000Z'));
      await third.applyPageWrites({
        writes: [
          {
            op: 'create',
            scopeId: scope.id,
            id: 'late-created',
            parentId: scope.id,
            name: 'created',
            position: 'zz',
            depth: 1,
            occurredAt: at('2023-01-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });
      expect((await third.getPage({ id: 'late-created', read: 'all' }))!.occurredAt).toEqual(
        at('2023-01-01T00:00:00.000Z'),
      );
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${lateSchema} CASCADE`);
    }
  });
});

/** Waits, up to five seconds, until a backend is blocked on a lock `holder` (a client or backend pid) holds. */
async function waitsOnLock(holder: PoolClient | number) {
  const pid = typeof holder === 'number' ? holder : (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
         AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`,
      [pid],
    );
    if (rows.length) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('no write blocked on the lock');
}

async function racesMarking(
  write: (scopeId: string, parentId: string) => Promise<KnowledgePageWrite | KnowledgePageWrite[]>,
) {
  const { scope } = await channel(`org:mark-race-${Math.random().toString(36).slice(2)}`);
  const parent = await store.createPage({ parentId: scope.id, name: 'later', key: 'later', provenance });
  const batchWrite = await write(scope.id, parent.id);
  // Pause marking just after its child scan, as a slow marking would be.
  let scanned!: () => void;
  let markingPid!: number;
  const scan = new Promise<void>(resolve => (scanned = resolve));
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  const { Client } = await import('pg');
  const query = Client.prototype.query;
  const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(async function (this: any, ...args: any[]) {
    const result = await (query as any).apply(this, args);
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (
      typeof text === 'string' &&
      /"parentId" = \$1 AND NOT "isScope" AND "deletedAt" IS NULL ORDER BY "id" LIMIT/.test(text)
    ) {
      markingPid ??= (this as { processID: number }).processID;
      scanned();
      await gate;
    }
    return result;
  } as any);
  const marking = store.sequences!.markSequence({ pageId: parent.id });
  let batch: Promise<unknown> | undefined;
  try {
    await Promise.race([
      scan,
      marking.then(() => {
        throw new Error('marking finished before its child scan');
      }),
    ]);
    batch = store.applyPageWrites({ writes: [batchWrite].flat() });
    // The batch must be waiting on marking's lock, not merely slow to start.
    await waitsOnLock(markingPid);
    release();
    await marking;
    // The batch waited, so it sees the sequence marking made and refuses, leaving nothing unplaced.
    await expect(batch).rejects.toBeInstanceOf(KnowledgePageBatchPlacementError);
  } finally {
    release();
    spy.mockRestore();
    await Promise.allSettled([marking, batch]);
  }
  const { items } = await store.sequences!.listItems({ sequenceId: parent.id, read: 'all', order: 'asc', limit: 10 });
  const { rows: children } = await pool.query<{ id: string }>(
    `SELECT "id" FROM "${schemaName}"."mastra_knowledge_pages" WHERE "parentId" = $1 AND "deletedAt" IS NULL`,
    [parent.id],
  );
  // Every child the parent has is on its timeline.
  expect(items.map(item => item.pageId).sort()).toEqual(children.map(child => child.id).sort());
  return children.length;
}

describe('KnowledgePG a batch writing children while their parent is marked a sequence', () => {
  const create = async (scopeId: string, parentId: string): Promise<KnowledgePageWrite> => ({
    op: 'create',
    id: createKnowledgeUlid(),
    scopeId,
    parentId,
    key: 'raced',
    name: 'raced',
    position: 'a0',
    depth: 2,
    occurredAt: at('2024-05-01T00:00:00.000Z'),
    provenance,
  });

  it('waits for the marking to create a child, then refuses it', async () => {
    expect(await racesMarking(create)).toBe(0);
  });

  it('waits for the marking to create a child alongside a delete, then refuses it', async () => {
    expect(
      await racesMarking(async (scopeId, parentId) => {
        const gone = await store.createPage({ parentId: scopeId, name: 'gone', key: 'gone', provenance });
        return [
          { op: 'delete', id: gone.id, scopeId, expectedVersion: gone.version, deletedBy: 'alex' },
          await create(scopeId, parentId),
        ];
      }),
    ).toBe(0);
  });

  it('waits for the marking to move a child in, then refuses it', async () => {
    expect(
      await racesMarking(async (scopeId, parentId) => {
        const page = await store.createPage({ parentId: scopeId, name: 'mover', key: 'mover', provenance });
        return {
          op: 'move',
          id: page.id,
          fromScopeId: scopeId,
          expectedVersion: page.version,
          parentId,
          scopeId,
          depth: 2,
          position: 'a0',
          provenance,
        };
      }),
    ).toBe(0);
  });
});

describe('KnowledgePG a batch that deadlocks with another writer', () => {
  it('is written again once the cycle is broken', async () => {
    const { scope } = await channel('org:deadlock');
    const doomed = await store.createPage({ parentId: scope.id, name: 'a-doomed', key: 'a-doomed', provenance });
    const destination = await store.createPage({ parentId: scope.id, name: 'z-dest', key: 'z-dest', provenance });
    const other = await pool.connect();
    const { Client } = await import('pg');
    const query = Client.prototype.query;
    const codes: string[] = [];
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(async function (this: any, ...args: any[]) {
      try {
        return await (query as any).apply(this, args);
      } catch (error) {
        codes.push((error as { code?: string }).code ?? '');
        throw error;
      }
    } as any);
    try {
      // The other writer waits long before it looks for cycles, so the batch is the one rolled back.
      await other.query('BEGIN');
      await other.query(`SET LOCAL deadlock_timeout = '10s'`);
      // The batch locks the destination and the deleted page together, in id order. The other writer
      // takes the later one first and the earlier one once the batch waits, closing the cycle.
      const [first, last] = [doomed.id, destination.id].sort();
      await other.query(`SELECT 1 FROM ${schemaName}.mastra_knowledge_pages WHERE "id" = $1 FOR UPDATE`, [last]);
      const batch = store.applyPageWrites({
        writes: [
          {
            op: 'create',
            id: 'DEADLOCK',
            scopeId: scope.id,
            parentId: destination.id,
            key: 'deadlock',
            name: 'deadlock',
            position: 'a0',
            depth: 2,
            provenance,
          },
          { op: 'delete', id: doomed.id, scopeId: scope.id, expectedVersion: doomed.version, deletedBy: 'alex' },
        ],
      });
      await waitsOnLock(other);
      await other.query(`SELECT 1 FROM ${schemaName}.mastra_knowledge_pages WHERE "id" = $1 FOR UPDATE`, [first]);
      await other.query('COMMIT');
      await batch;
    } finally {
      spy.mockRestore();
      await other.query('ROLLBACK').catch(() => {});
      other.release();
    }
    // The first attempt was the one rolled back; the second wrote the batch.
    expect(codes).toContain('40P01');
    expect((await store.getPage({ id: doomed.id, read: 'all' }))!.deletedAt).toBeInstanceOf(Date);
    expect((await store.getPage({ id: 'DEADLOCK', read: 'all' }))!.parentId).toBe(destination.id);
  });
});

describe('KnowledgePG page times in year zero', () => {
  it('stores them singly and in batches, and places single writes, as the importer accepts them', async () => {
    const { scope, page, read } = await channel('org:year-zero');
    const zero = at('0000-01-01T00:00:00.000Z');
    const later = at('0000-06-01T00:00:00.000Z');
    expect(zero.getUTCFullYear()).toBe(0);
    const single = await store.createPage({ parentId: page.id, name: 'single', occurredAt: zero, provenance });
    expect(single.occurredAt?.toISOString()).toBe(zero.toISOString());
    const updated = await store.updatePage({
      id: single.id,
      expectedVersion: single.version,
      occurredAt: later,
      provenance,
    });
    expect(updated.occurredAt?.toISOString()).toBe(later.toISOString());
    expect(await read()).toEqual([{ name: 'single', at: later.toISOString() }]);
    // A batch stores them too, under a plain page: a batch doesn't place timeline children.
    const folder = await store.createPage({ parentId: scope.id, name: 'folder', key: 'folder', provenance });
    await store.applyPageWrites({
      writes: [
        {
          op: 'create',
          id: 'ZERO',
          scopeId: scope.id,
          parentId: folder.id,
          key: 'zero',
          name: 'batched',
          position: 'a0',
          depth: 2,
          occurredAt: later,
          provenance,
        },
      ],
    });
    const batched = (await store.getPage({ id: 'ZERO', read: 'all' }))!;
    expect(batched.occurredAt?.toISOString()).toBe(later.toISOString());
    await store.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: 'ZERO',
          scopeId: scope.id,
          expectedVersion: batched.version,
          occurredAt: zero,
          provenance,
        },
      ],
    });
    expect((await store.getPage({ id: 'ZERO', read: 'all' }))!.occurredAt?.toISOString()).toBe(zero.toISOString());
  });
});

describe('KnowledgePG a batch on a schema from before page times while the column is being added', () => {
  it('waits for the column and stores the time', async () => {
    const raceSchema = 'knowledge_page_time_column_race';
    await pool.query(`DROP SCHEMA IF EXISTS ${raceSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${raceSchema}`);
    const migration = await pool.connect();
    try {
      await new KnowledgePG({ pool, schemaName: raceSchema }).init();
      await pool.query(`ALTER TABLE ${raceSchema}.mastra_knowledge_pages DROP COLUMN "occurredAt"`);
      const old = new KnowledgePG({ pool, schemaName: raceSchema });
      const { scope } = await old.materializeScope({
        address: 'org:race',
        declaration: 'org:$orgId',
        name: 'race',
        provenance,
      });
      // A write on the old schema: the store learns the column is missing.
      const page = await old.createPage({ parentId: scope.id, name: 'p', provenance });
      // A migration adds the column and holds its lock while the batch starts.
      await migration.query('BEGIN');
      await migration.query(`ALTER TABLE ${raceSchema}.mastra_knowledge_pages ADD COLUMN "occurredAt" timestamptz`);
      const batch = old.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: page.id,
            expectedVersion: page.version,
            occurredAt: at('2021-01-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });
      await waitsOnLock(migration);
      await migration.query('COMMIT');
      await batch;
      expect((await old.getPage({ id: page.id, read: 'all' }))!.occurredAt?.toISOString()).toBe(
        '2021-01-01T00:00:00.000Z',
      );
    } finally {
      await migration.query('ROLLBACK').catch(() => {});
      migration.release();
      await pool.query(`DROP SCHEMA IF EXISTS ${raceSchema} CASCADE`);
    }
  });
});

describe('KnowledgePG page times outside years 1 to 9999', () => {
  it('round-trips BC and five-digit years through the page and the timeline', async () => {
    const { page, read } = await channel('org:eras');
    const times = ['-000001-03-01T12:30:00.000Z', '-004712-06-01T00:00:00.000Z', '+010000-01-01T00:00:00.000Z'];
    for (const [i, time] of times.entries()) {
      const created = await store.createPage({ parentId: page.id, name: `t${i}`, occurredAt: at(time), provenance });
      expect(created.occurredAt?.toISOString()).toBe(time);
    }
    expect(await read()).toEqual([
      { name: 't1', at: times[1] },
      { name: 't0', at: times[0] },
      { name: 't2', at: times[2] },
    ]);
    await expect(
      store.createPage({ parentId: page.id, name: 'early', occurredAt: at('-004713-01-01T00:00:00.000Z'), provenance }),
    ).rejects.toThrow('before 4713 BC');
  });
});

describe('KnowledgePG a write that sets a page time it already has', () => {
  it('leaves the timeline item credited to whoever placed it', async () => {
    const { scope, page } = await channel('org:same-time');
    const time = at('2024-04-01T00:00:00.000Z');
    const credit = async () =>
      (await store.sequences!.listItems({ sequenceId: page.id, read: 'all', order: 'asc', limit: 10 })).items.map(
        item => [item.occurredAt?.toISOString(), item.writtenBy, item.version],
      );
    const child = await store.createPage({
      parentId: page.id,
      name: 'child',
      occurredAt: time,
      provenance: { author: 'alice' },
    });
    const placed = await credit();
    expect(placed).toEqual([[time.toISOString(), 'alice', 1]]);
    // Bob writes the same time: the item doesn't change, so neither does its credit.
    await store.updatePage({
      id: child.id,
      expectedVersion: child.version,
      occurredAt: time,
      provenance: { author: 'bob' },
    });
    expect(await credit()).toEqual(placed);
  });
});

describe('KnowledgePG sequence tables provisioned in a transaction that rolls back', () => {
  it('are looked for again by the next batch', async () => {
    const pagesOnly = 'knowledge_page_time_rollback';
    await pool.query(`DROP SCHEMA IF EXISTS ${pagesOnly} CASCADE`);
    await pool.query(`CREATE SCHEMA ${pagesOnly}`);
    try {
      const root = new KnowledgePG({ pool, schemaName: pagesOnly });
      await root.init();
      await pool.query(
        `DROP TABLE ${pagesOnly}.mastra_knowledge_sequence_item_links, ${pagesOnly}.mastra_knowledge_sequence_items, ${pagesOnly}.mastra_knowledge_sequences`,
      );
      const fresh = new KnowledgePG({ pool, schemaName: pagesOnly });
      await expect(
        fresh.transaction(async view => {
          await view.init();
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      const { scope } = await fresh.materializeScope({
        address: 'org:rollback',
        declaration: 'org:$orgId',
        name: 'org:rollback',
        provenance,
      });
      const parent = await fresh.createPage({ parentId: scope.id, name: 'parent', provenance });
      const id = createKnowledgeUlid();
      await fresh.applyPageWrites({
        writes: [
          {
            op: 'create',
            id,
            scopeId: scope.id,
            parentId: parent.id,
            key: 'child',
            name: 'child',
            position: 'a0',
            depth: 2,
            provenance,
          },
        ],
      });
      expect((await fresh.getPage({ id, read: 'all' }))?.name).toBe('child');
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${pagesOnly} CASCADE`);
    }
  });
});

describe('KnowledgePG a note search hit', () => {
  it('reads its page time back, BC and five-digit years included, whatever the session time zone', async () => {
    const { scope, page } = await channel('org:note-times');
    // New York's 1850 offset is -04:56:02, which PostgreSQL writes to the second.
    const zoned = new Pool({ connectionString, options: '-c TimeZone=America/New_York' });
    const reader = new KnowledgePG({ pool: zoned, schemaName });
    try {
      for (const iso of [
        '0000-01-01T00:00:00.000Z',
        '-000100-06-15T12:30:00.000Z',
        '+010000-01-01T00:00:00.000Z',
        '1850-06-01T12:00:00.000Z',
      ]) {
        const child = await store.createPage({
          parentId: page.id,
          name: `era ${iso}`,
          occurredAt: at(iso),
          provenance,
        });
        await store.addNote({ pageId: child.id, text: `zyxera${child.id}`, stampScopeIds: [scope.id], provenance });
        for (const searcher of [store, reader]) {
          const hits = await searcher.searchPages({ query: `zyxera${child.id}`, read: 'all' });
          const hit = hits.find(found => found.type === 'note');
          expect(hit?.page?.occurredAt?.toISOString()).toBe(at(iso).toISOString());
        }
      }
    } finally {
      await zoned.end();
    }
  });
});

describe('KnowledgePG a batch time PostgreSQL cannot store', () => {
  it('is dropped on a schema without the time column and rejected on one with it', async () => {
    const own = 'knowledge_page_time_unstorable';
    await pool.query(`DROP SCHEMA IF EXISTS ${own} CASCADE`);
    await pool.query(`CREATE SCHEMA ${own}`);
    try {
      const current = new KnowledgePG({ pool, schemaName: own });
      await current.init();
      const { scope } = await current.materializeScope({
        address: 'org:unstorable',
        declaration: 'org:$orgId',
        name: 'org:unstorable',
        provenance,
      });
      const parent = await current.createPage({ parentId: scope.id, name: 'parent', provenance });
      const ancient = at('-004713-01-01T00:00:00.000Z');
      const create = (store: KnowledgePG, name: string) => {
        const id = createKnowledgeUlid();
        return store
          .applyPageWrites({
            writes: [
              {
                op: 'create',
                id,
                scopeId: scope.id,
                parentId: parent.id,
                key: name,
                name,
                position: `a${name.length}`,
                depth: 2,
                occurredAt: ancient,
                provenance,
              },
            ],
          })
          .then(() => store.getPage({ id, read: 'all' }));
      };
      await expect(create(current, 'current')).rejects.toThrow('4713 BC');
      await pool.query(`ALTER TABLE ${own}.mastra_knowledge_pages DROP COLUMN "occurredAt"`);
      // A fresh store's first write, then a store that already knows the column is missing.
      const old = new KnowledgePG({ pool, schemaName: own });
      expect(await create(old, 'first').then(page => [page?.name, page?.occurredAt])).toEqual(['first', undefined]);
      expect(await create(old, 'known').then(page => [page?.name, page?.occurredAt])).toEqual(['known', undefined]);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${own} CASCADE`);
    }
  });
});
