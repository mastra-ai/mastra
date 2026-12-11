import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import type { KnowledgePageWrite } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from '.';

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

  it('places pages a batch creates, updates, moves in and out of, and deletes under a timeline', async () => {
    const { scope, page, read } = await channel('org:batch');
    const elsewhere = await store.createPage({ parentId: scope.id, name: 'elsewhere', key: 'elsewhere', provenance });
    const create = (id: string, parentId: string, depth: number, occurredAt?: Date): KnowledgePageWrite => ({
      op: 'create',
      id,
      scopeId: scope.id,
      parentId,
      key: id.toLowerCase(),
      name: id,
      position: `a${id.length}`,
      depth,
      ...(occurredAt ? { occurredAt } : {}),
      provenance,
    });
    await store.applyPageWrites({
      writes: [
        create('T1', page.id, 2, at('2024-02-01T00:00:00.000Z')),
        create('T2', page.id, 2, at('2024-01-01T00:00:00.000Z')),
        create('OUTSIDE', elsewhere.id, 2, at('2024-01-15T00:00:00.000Z')),
      ],
    });
    expect(await read()).toEqual([
      { name: 'T2', at: '2024-01-01T00:00:00.000Z' },
      { name: 'T1', at: '2024-02-01T00:00:00.000Z' },
    ]);

    // Update a time; move a page in from outside, and one out; delete one.
    const [t1, outside] = await Promise.all(['T1', 'OUTSIDE'].map(id => store.getPage({ id, read: 'all' })));
    await store.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: 'T1',
          scopeId: scope.id,
          expectedVersion: t1!.version,
          occurredAt: at('2023-12-01T00:00:00.000Z'),
          provenance,
        },
        {
          op: 'move',
          id: 'OUTSIDE',
          fromScopeId: scope.id,
          expectedVersion: outside!.version,
          parentId: page.id,
          scopeId: scope.id,
          depth: 2,
          position: 'b0',
          provenance,
        },
      ],
    });
    expect(await read()).toEqual([
      { name: 'T1', at: '2023-12-01T00:00:00.000Z' },
      { name: 'T2', at: '2024-01-01T00:00:00.000Z' },
      { name: 'OUTSIDE', at: '2024-01-15T00:00:00.000Z' },
    ]);
    const [t2, inside] = await Promise.all(['T2', 'OUTSIDE'].map(id => store.getPage({ id, read: 'all' })));
    await store.applyPageWrites({
      writes: [
        {
          op: 'move',
          id: 'OUTSIDE',
          fromScopeId: scope.id,
          expectedVersion: inside!.version,
          parentId: elsewhere.id,
          scopeId: scope.id,
          depth: 2,
          position: 'b1',
          provenance,
        },
        { op: 'delete', id: 'T2', scopeId: scope.id, expectedVersion: t2!.version, deletedBy: 'alex' },
      ],
    });
    expect(await read()).toEqual([{ name: 'T1', at: '2023-12-01T00:00:00.000Z' }]);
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
      await old.applyPageWrites({
        writes: [
          {
            op: 'create',
            scopeId: scope.id,
            id: 'batched',
            parentId: channelPage.id,
            name: 'batched',
            position: 'zz',
            depth: 2,
            occurredAt: at('2019-01-01T00:00:00.000Z'),
            provenance,
          },
          {
            op: 'update',
            scopeId: scope.id,
            id: timed.id,
            expectedVersion: timed.version,
            name: 'timed2',
            occurredAt: null,
            provenance,
          },
        ],
      });
      const batched = (await old.getPage({ id: 'batched', read: 'all' }))!;
      expect(batched.occurredAt).toBeUndefined();
      const { items } = await old.sequences!.listItems({
        sequenceId: channelPage.id,
        read: 'all',
        order: 'asc',
        limit: 10,
      });
      const created = new Map([renamed, timed, batched].map(page => [page.id, page.createdAt.toISOString()]));
      expect(items.map(item => [item.title, item.occurredAt!.toISOString()]).sort()).toEqual(
        [
          ['batched', created.get('batched')!],
          ['renamed', created.get(renamed.id)!],
          ['timed2', created.get(timed.id)!],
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
      await old.applyPageWrites({
        writes: [
          {
            op: 'update',
            scopeId: scope.id,
            id: renamed.id,
            expectedVersion: renamed.version,
            occurredAt: at('2017-01-01T00:00:00.000Z'),
            provenance,
          },
        ],
      });
      expect((await old.getPage({ id: renamed.id, read: 'all' }))!.occurredAt).toEqual(at('2017-01-01T00:00:00.000Z'));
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

async function racesMarking(write: (scopeId: string, parentId: string) => Promise<KnowledgePageWrite>) {
  const { scope } = await channel(`org:mark-race-${Math.random().toString(36).slice(2)}`);
  const parent = await store.createPage({ parentId: scope.id, name: 'later', key: 'later', provenance });
  const batchWrite = await write(scope.id, parent.id);
  // Pause marking just after its child scan, as a slow marking would be.
  let scanned!: () => void;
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
      scanned();
      await gate;
    }
    return result;
  } as any);
  try {
    const marking = store.sequences!.markSequence({ pageId: parent.id });
    await scan;
    let batchDone = false;
    const batch = store.applyPageWrites({ writes: [batchWrite] }).then(() => (batchDone = true));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(batchDone).toBe(false);
    release();
    await marking;
    await batch;
  } finally {
    release();
    spy.mockRestore();
  }
  const { items } = await store.sequences!.listItems({ sequenceId: parent.id, read: 'all', order: 'asc', limit: 10 });
  return items.map(item => [item.pageId, item.occurredAt?.toISOString()]);
}

describe('KnowledgePG a batch writing children while their parent is marked a sequence', () => {
  it('waits for the marking to create a child, so the child lands on the timeline', async () => {
    expect(
      await racesMarking(async (scopeId, parentId) => ({
        op: 'create',
        id: 'RACED',
        scopeId,
        parentId,
        key: 'raced',
        name: 'raced',
        position: 'a0',
        depth: 2,
        occurredAt: at('2024-05-01T00:00:00.000Z'),
        provenance,
      })),
    ).toEqual([['RACED', '2024-05-01T00:00:00.000Z']]);
  });

  it('waits for the marking to move a child in, so the child lands on the timeline', async () => {
    let moved!: string;
    expect(
      await racesMarking(async (scopeId, parentId) => {
        const page = await store.createPage({
          parentId: scopeId,
          name: 'mover',
          key: 'mover',
          occurredAt: at('2024-07-01T00:00:00.000Z'),
          provenance,
        });
        moved = page.id;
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
    ).toEqual([[moved, '2024-07-01T00:00:00.000Z']]);
  });
});

describe('KnowledgePG a batch that retimes a page as one author and edits it as another', () => {
  it('credits the timeline item to the author who retimed it', async () => {
    const { scope, page } = await channel('org:actor');
    const child = await store.createPage({
      parentId: page.id,
      name: 'child',
      occurredAt: at('2024-01-01T00:00:00.000Z'),
      provenance,
    });
    await store.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: child.id,
          scopeId: scope.id,
          expectedVersion: child.version,
          occurredAt: at('2024-06-01T00:00:00.000Z'),
          provenance: { author: 'alice' },
        },
        {
          op: 'update',
          id: child.id,
          scopeId: scope.id,
          expectedVersion: child.version + 1,
          body: 'edited',
          provenance: { author: 'bob' },
        },
      ],
    });
    expect((await store.getPage({ id: child.id, read: 'all' }))!.updatedBy).toEqual({ author: 'bob' });
    const { items } = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', order: 'asc', limit: 10 });
    expect(items.map(item => [item.occurredAt?.toISOString(), item.writtenBy])).toEqual([
      ['2024-06-01T00:00:00.000Z', 'alice'],
    ]);
  });
});

describe('KnowledgePG page times in year zero', () => {
  it('stores and places them, singly and in batches, as the importer accepts them', async () => {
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
    await store.applyPageWrites({
      writes: [
        {
          op: 'create',
          id: 'ZERO',
          scopeId: scope.id,
          parentId: page.id,
          key: 'zero',
          name: 'batched',
          position: 'a0',
          depth: 2,
          occurredAt: later,
          provenance,
        },
        {
          op: 'update',
          id: single.id,
          scopeId: scope.id,
          expectedVersion: updated.version,
          occurredAt: zero,
          provenance,
        },
      ],
    });
    expect((await store.getPage({ id: 'ZERO', read: 'all' }))!.occurredAt?.toISOString()).toBe(later.toISOString());
    expect((await store.getPage({ id: single.id, read: 'all' }))!.occurredAt?.toISOString()).toBe(zero.toISOString());
    expect(await read()).toEqual([
      { name: 'single', at: zero.toISOString() },
      { name: 'batched', at: later.toISOString() },
    ]);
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
      await new Promise(resolve => setTimeout(resolve, 300));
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

describe('KnowledgePG a batch moving a page under a parent being marked a sequence', () => {
  it('locks the parent before the page, as marking does', async () => {
    const { scope } = await channel('org:move-order');
    // The page sorts before its parent, so id order alone would lock it first.
    const page = await store.createPage({ parentId: scope.id, name: 'a-page', key: 'a-page', provenance });
    const parent = await store.createPage({ parentId: scope.id, name: 'z-parent', key: 'z-parent', provenance });
    expect(page.id < parent.id).toBe(true);
    const marking = await pool.connect();
    try {
      // Marking holds the parent and has yet to lock its children.
      await marking.query('BEGIN');
      await marking.query(`SELECT 1 FROM ${schemaName}.mastra_knowledge_pages WHERE "id" = $1 FOR UPDATE`, [parent.id]);
      const batch = store.applyPageWrites({
        writes: [
          {
            op: 'move',
            id: page.id,
            fromScopeId: scope.id,
            expectedVersion: page.version,
            parentId: parent.id,
            scopeId: scope.id,
            depth: 2,
            position: 'a0',
            provenance,
          },
        ],
      });
      await new Promise(resolve => setTimeout(resolve, 300));
      // The batch waits on the parent without holding the page, so marking can still lock it.
      const child = await marking.query(
        `SELECT 1 FROM ${schemaName}.mastra_knowledge_pages WHERE "id" = $1 FOR UPDATE NOWAIT`,
        [page.id],
      );
      expect(child.rows).toHaveLength(1);
      await marking.query('COMMIT');
      await batch;
    } finally {
      await marking.query('ROLLBACK').catch(() => {});
      marking.release();
    }
    expect((await store.getPage({ id: page.id, read: 'all' }))!.parentId).toBe(parent.id);
  });
});

describe('KnowledgePG a batch that deadlocks with another writer', () => {
  it('is written again once the cycle is broken', async () => {
    const { scope } = await channel('org:deadlock');
    const doomed = await store.createPage({ parentId: scope.id, name: 'a-doomed', key: 'a-doomed', provenance });
    const destination = await store.createPage({ parentId: scope.id, name: 'z-dest', key: 'z-dest', provenance });
    const other = await pool.connect();
    try {
      // The other writer waits long before it looks for cycles, so the batch is the one rolled back.
      await other.query('BEGIN');
      await other.query(`SET LOCAL deadlock_timeout = '10s'`);
      await other.query(`SELECT 1 FROM ${schemaName}.mastra_knowledge_pages WHERE "id" = $1 FOR UPDATE`, [doomed.id]);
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
      // The batch holds the destination and waits on the page; taking the destination closes the cycle.
      await new Promise(resolve => setTimeout(resolve, 300));
      await other.query(`SELECT 1 FROM ${schemaName}.mastra_knowledge_pages WHERE "id" = $1 FOR UPDATE`, [
        destination.id,
      ]);
      await other.query('COMMIT');
      await batch;
    } finally {
      await other.query('ROLLBACK').catch(() => {});
      other.release();
    }
    expect((await store.getPage({ id: doomed.id, read: 'all' }))!.deletedAt).toBeDefined();
    expect((await store.getPage({ id: 'DEADLOCK', read: 'all' }))!.parentId).toBe(destination.id);
  });
});
