import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';

import type { KnowledgePageWrite } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LibSQLStore } from '../../index';

import { KnowledgeLibSQL } from '.';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-page-time-'));
const client = createClient({ url: `file:${join(dir, 'knowledge.db')}` });
const store = new KnowledgeLibSQL({ client });
const provenance = { author: 'alex' };

beforeAll(async () => {
  await store.init();
});
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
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

describe('KnowledgeLibSQL page time on a parent timeline', () => {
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

describe('KnowledgeLibSQL importer thread pages on the channel timeline', () => {
  it('backfills threads beside their messages, and a rerun changes nothing', async () => {
    const knowledge = new Knowledge({
      scopes: { 'docs:$orgId': {} },
      storage: new LibSQLStore({ id: 'page-time', url: `file:${join(dir, 'import.db')}` }),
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
  });
});

describe('KnowledgeLibSQL pages from before page times', () => {
  it('gains the time column on init; older pages keep sorting at createdAt', async () => {
    const { page, read } = await channel('org:upgrade');
    const old = await store.createPage({ parentId: page.id, name: 'old', provenance });
    await client.execute('ALTER TABLE mastra_knowledge_pages DROP COLUMN occurredAt');
    const upgraded = new KnowledgeLibSQL({ client });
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

describe('KnowledgeLibSQL importer children of a position sequence', () => {
  it('appends a child after a standalone item', async () => {
    await appendsAfterStandalone(
      new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: new LibSQLStore({ id: 'page-time-position', url: `file:${join(dir, 'position.db')}` }),
        importers: [new Chat({ id: 'b1', target: 'docs:acme#chat' })],
      }),
    );
  });
});

describe('KnowledgeLibSQL a failed page batch', () => {
  it('leaves page times and timeline items as they were', rollsBackFailedBatch);
});

describe('KnowledgeLibSQL pages on a schema from before page times, without init', () => {
  it('writes pages singly and in batches, and places them at createdAt', async () => {
    const oldClient = createClient({ url: `file:${join(dir, 'pre-upgrade.db')}` });
    try {
      const provisioned = new KnowledgeLibSQL({ client: oldClient });
      await provisioned.init();
      await oldClient.execute('ALTER TABLE mastra_knowledge_pages DROP COLUMN occurredAt');
      // Opened as an app with initialization disabled would: no init, so no new column.
      const old = new KnowledgeLibSQL({ client: oldClient });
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
      const fresh = new KnowledgeLibSQL({ client: oldClient });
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
      await new KnowledgeLibSQL({ client: oldClient }).init();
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
      oldClient.close();
    }
  });
});

describe('KnowledgeLibSQL a store opened on a schema from before page times, then initialized', () => {
  it('stores the time of a batch that is the first write after init', async () => {
    const lateClient = createClient({ url: `file:${join(dir, 'late-init.db')}` });
    try {
      await new KnowledgeLibSQL({ client: lateClient }).init();
      await lateClient.execute('ALTER TABLE mastra_knowledge_pages DROP COLUMN occurredAt');
      const old = new KnowledgeLibSQL({ client: lateClient });
      const other = new KnowledgeLibSQL({ client: lateClient });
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
      const third = new KnowledgeLibSQL({ client: lateClient });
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
      lateClient.close();
    }
  });
});

describe('KnowledgeLibSQL a batch that retimes a page as one author and edits it as another', () => {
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
describe('KnowledgeLibSQL page times in year zero', () => {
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

describe('KnowledgeLibSQL a write that sets a page time it already has', () => {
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
    // Bob writes the same time singly, then in a batch: the item doesn't change, so neither does its credit.
    const single = await store.updatePage({
      id: child.id,
      expectedVersion: child.version,
      occurredAt: time,
      provenance: { author: 'bob' },
    });
    expect(await credit()).toEqual(placed);
    await store.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: child.id,
          scopeId: scope.id,
          expectedVersion: single.version,
          occurredAt: time,
          provenance: { author: 'bob' },
        },
      ],
    });
    expect(await credit()).toEqual(placed);
  });
});

describe('KnowledgeLibSQL a batch that retimes a page and then sets the same time again', () => {
  it('credits the timeline item to the write that changed it', async () => {
    const { scope, page } = await channel('org:same-time-batch');
    const child = await store.createPage({
      parentId: page.id,
      name: 'child',
      occurredAt: at('2024-01-01T00:00:00.000Z'),
      provenance,
    });
    const time = at('2024-04-01T00:00:00.000Z');
    await store.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: child.id,
          scopeId: scope.id,
          expectedVersion: child.version,
          occurredAt: time,
          provenance: { author: 'alice' },
        },
        {
          op: 'update',
          id: child.id,
          scopeId: scope.id,
          expectedVersion: child.version + 1,
          occurredAt: time,
          provenance: { author: 'bob' },
        },
      ],
    });
    const { items } = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', order: 'asc', limit: 10 });
    expect(items.map(item => [item.occurredAt?.toISOString(), item.writtenBy])).toEqual([
      [time.toISOString(), 'alice'],
    ]);
  });
});

describe('KnowledgeLibSQL a batch that renames a page and then gives it the same name again', () => {
  it('credits the timeline item to the rename', async () => {
    const { scope, page } = await channel('org:same-name-batch');
    const child = await store.createPage({ parentId: page.id, name: 'Old', provenance });
    await store.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: child.id,
          scopeId: scope.id,
          expectedVersion: child.version,
          name: 'New',
          provenance: { author: 'alice' },
        },
        {
          op: 'update',
          id: child.id,
          scopeId: scope.id,
          expectedVersion: child.version + 1,
          name: 'New',
          provenance: { author: 'bob' },
        },
      ],
    });
    const { items } = await store.sequences!.listItems({ sequenceId: page.id, read: 'all', order: 'asc', limit: 10 });
    expect(items.map(item => [item.title, item.writtenBy])).toEqual([['New', 'alice']]);
  });
});
