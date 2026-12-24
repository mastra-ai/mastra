import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
import { InMemoryKnowledgeImportersStorage } from '../../storage/domains/knowledge/importers-inmemory';
import { InMemoryKnowledgeStorage } from '../../storage/domains/knowledge/inmemory';
import { InMemoryKnowledgePageStore } from '../../storage/domains/knowledge/pages-inmemory';
import { Knowledge } from '../index';
import { KnowledgeImporter } from './define';
import type { KnowledgeImporterContext } from './define';
import type { KnowledgeImporterOp, KnowledgeImportItem } from './types';

const channel: KnowledgeImporterOp = {
  op: 'upsert',
  item: { sourceId: 'channel', title: 'Channel', body: '', sequence: { orderBy: 'timeline' } },
};
const thread = (
  sourceId: string,
  occurredAt?: string,
  extra: Partial<KnowledgeImportItem> = {},
): KnowledgeImporterOp => ({
  op: 'upsert',
  item: {
    sourceId,
    title: sourceId,
    body: `body of ${sourceId}`,
    parent: 'channel',
    ...(occurredAt ? { occurredAt } : {}),
    ...extra,
  },
});

function setup() {
  let ops: KnowledgeImporterOp[] = [];
  const knowledge = new Knowledge({
    storage: new InMemoryStore(),
    scopes: { 'docs:$orgId': {} },
    importers: [
      new (class extends KnowledgeImporter({ id: 'chat', label: 'Chat' }) {
        async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
          for (const op of ops) {
            if (op.op === 'upsert') await ctx.items.upsert(op.item);
            else if (op.op === 'declare') await ctx.items.declare(op.item);
          }
        }
      })({ id: 'b1', target: 'docs:acme#chat' }),
    ],
  });
  const run = async (next: KnowledgeImporterOp[]) => {
    ops = next;
    const receipt = await knowledge.importers!.run('b1');
    expect(receipt).toMatchObject({ outcome: 'succeeded' });
    return receipt;
  };
  const timeline = async () => {
    const storage = await knowledge.getStorage();
    const [scope] = await storage.getScopesByAddress(['docs:acme']);
    const page = (key: string) =>
      storage.getPageByPath({ scopeId: scope!.id, path: ['chat', ...key.split('/')], read: 'all' });
    const sequence = (await page('channel'))!;
    const read = async (window: { since?: Date; until?: Date } = {}) => {
      const { items } = await storage.sequences!.listItems({
        sequenceId: sequence.id,
        read: 'all',
        limit: 50,
        ...window,
      });
      const names = new Map<string, string>();
      for (const item of items)
        names.set(item.pageId!, (await storage.getPage({ id: item.pageId!, read: 'all' }))!.name);
      return items.map(item => ({
        name: names.get(item.pageId!)!,
        at: item.occurredAt!.toISOString(),
        version: item.version,
      }));
    };
    return { storage, page, read };
  };
  return { run, timeline };
}

const paths: [string, boolean][] = [
  ['batched flush', true],
  ['per-op flush', false],
];

describe.each(paths)('a child page on its parent timeline at the import item’s time (%s)', (_name, batched) => {
  const writeNodes = Object.getOwnPropertyDescriptor(InMemoryKnowledgeImportersStorage.prototype, 'writeNodes')!;
  beforeEach(() => {
    if (!batched) {
      Object.defineProperty(InMemoryKnowledgeImportersStorage.prototype, 'writeNodes', {
        value: undefined,
        configurable: true,
        writable: true,
      });
    }
  });
  afterEach(() => {
    Object.defineProperty(InMemoryKnowledgeImportersStorage.prototype, 'writeNodes', writeNodes);
  });

  it('sorts a child by its given time, keeps createdAt without one, and honours windows', async () => {
    const { run, timeline } = setup();
    await run([channel, thread('a', '2020-01-02T00:00:00.000Z'), thread('b', '2020-01-01T00:00:00.000Z'), thread('c')]);
    const { page, read } = await timeline();
    const c = (await page('channel/c'))!;
    expect(c.occurredAt).toBeUndefined();
    expect((await page('channel/a'))!.occurredAt).toEqual(new Date('2020-01-02T00:00:00.000Z'));
    expect((await read()).map(({ name, at }) => [name, at])).toEqual([
      ['c', c.createdAt.toISOString()],
      ['a', '2020-01-02T00:00:00.000Z'],
      ['b', '2020-01-01T00:00:00.000Z'],
    ]);
    const window = await read({
      since: new Date('2020-01-01T12:00:00.000Z'),
      until: new Date('2020-01-03T00:00:00.000Z'),
    });
    expect(window.map(item => item.name)).toEqual(['a']);
  });

  it('writes nothing on a rerun with the same times', async () => {
    const { run, timeline } = setup();
    const ops = [channel, thread('a', '2020-01-02T00:00:00.000Z'), thread('c')];
    await run(ops);
    const { page, read } = await timeline();
    const before = { items: await read(), a: await page('channel/a') };
    const receipt = await run(ops);
    expect(receipt.counts).toMatchObject({ created: 0, updated: 0, unchanged: 3 });
    expect(await read()).toEqual(before.items);
    expect((await page('channel/a'))!.version).toBe(before.a!.version);
  });

  it('moves an item to a new time, gives an existing page its first time, and a declare keeps it', async () => {
    const { run, timeline } = setup();
    await run([channel, thread('a', '2020-01-02T00:00:00.000Z'), thread('old')]);
    await run([
      channel,
      thread('a', '2020-01-05T00:00:00.000Z'),
      // An import from before times gets one on its next run.
      thread('old', '2019-06-01T00:00:00.000Z'),
    ]);
    const { read, page } = await timeline();
    expect((await read()).map(({ name, at }) => [name, at])).toEqual([
      ['a', '2020-01-05T00:00:00.000Z'],
      ['old', '2019-06-01T00:00:00.000Z'],
    ]);
    await run([{ op: 'declare', item: { sourceId: 'a', title: 'a renamed', parent: 'channel' } }]);
    expect((await read()).map(({ name, at }) => [name, at])).toContainEqual(['a renamed', '2020-01-05T00:00:00.000Z']);
    // An upsert without one goes back to when the page was created.
    await run([channel, thread('old')]);
    const old = (await page('channel/old'))!;
    expect(old.occurredAt).toBeUndefined();
    expect((await read()).find(item => item.name === 'old')!.at).toBe(old.createdAt.toISOString());
  });
});

describe('the page store places a child at its occurredAt', () => {
  it('on create, update and clear, and a rename keeps it', async () => {
    const { run, timeline } = setup();
    await run([channel]);
    const { storage, page, read } = await timeline();
    const parent = (await page('channel'))!;
    const provenance = { author: 'test' } as never;
    let child = await storage.createPage({
      parentId: parent.id,
      name: 'direct',
      occurredAt: new Date('2021-03-01T00:00:00.000Z'),
      provenance,
    });
    expect(child.occurredAt).toEqual(new Date('2021-03-01T00:00:00.000Z'));
    expect((await read()).map(item => item.at)).toEqual(['2021-03-01T00:00:00.000Z']);
    child = await storage.updatePage({ id: child.id, expectedVersion: child.version, name: 'renamed', provenance });
    expect((await read()).map(({ name, at }) => [name, at])).toEqual([['renamed', '2021-03-01T00:00:00.000Z']]);
    child = await storage.updatePage({
      id: child.id,
      expectedVersion: child.version,
      occurredAt: new Date('2021-04-01T00:00:00.000Z'),
      provenance,
    });
    expect((await read()).map(item => item.at)).toEqual(['2021-04-01T00:00:00.000Z']);
    child = await storage.updatePage({ id: child.id, expectedVersion: child.version, occurredAt: null, provenance });
    expect(child.occurredAt).toBeUndefined();
    expect((await read()).map(item => item.at)).toEqual([child.createdAt.toISOString()]);
  });
});

describe.each(paths)('review follow-ups (%s)', (_name, batched) => {
  const writeNodes = Object.getOwnPropertyDescriptor(InMemoryKnowledgeImportersStorage.prototype, 'writeNodes')!;
  beforeEach(() => {
    if (!batched) {
      Object.defineProperty(InMemoryKnowledgeImportersStorage.prototype, 'writeNodes', {
        value: undefined,
        configurable: true,
        writable: true,
      });
    }
  });
  afterEach(() => {
    Object.defineProperty(InMemoryKnowledgeImportersStorage.prototype, 'writeNodes', writeNodes);
  });

  it('appends a child after a standalone item on a position sequence', async () => {
    const list: KnowledgeImporterOp = {
      op: 'upsert',
      item: { sourceId: 'list', title: 'List', body: '', sequence: { orderBy: 'position' } },
    };
    const { run, timeline } = setup();
    await run([list]);
    const { storage, page } = await timeline();
    const sequence = (await page('list'))!;
    await storage.sequences!.upsertItems({
      sequenceId: sequence.id,
      items: [{ externalId: 'standalone', title: 'Standalone', writtenBy: 'user:alex', resolvedSchema: null }],
    });
    await run([list, { op: 'upsert', item: { sourceId: 'x', title: 'x', body: 'x', parent: 'list' } }]);
    const { items } = await storage.sequences!.listItems({ sequenceId: sequence.id, read: 'all', limit: 10 });
    expect(items.map(item => item.title)).toEqual(['Standalone', 'x']);
    expect(new Set(items.map(item => item.position)).size).toBe(2);
  });

  it('a store without sequences reports a resent item with a time as unchanged', async () => {
    const pages = InMemoryKnowledgePageStore.prototype;
    const create = pages.createPage;
    const update = pages.updatePage;
    const sequences = Object.getOwnPropertyDescriptor(InMemoryKnowledgeStorage.prototype, 'sequences')!;
    // Like MongoDB and MySQL: no sequence storage, and the page time isn't kept.
    pages.createPage = function (input) {
      const { occurredAt: _drop, ...rest } = input;
      return create.call(this, rest);
    };
    pages.updatePage = function (input) {
      const { occurredAt: _drop, ...rest } = input;
      return update.call(this, rest);
    };
    Object.defineProperty(InMemoryKnowledgeStorage.prototype, 'sequences', {
      get: () => undefined,
      configurable: true,
    });
    try {
      const { run } = setup();
      const ops: KnowledgeImporterOp[] = [
        { op: 'upsert', item: { sourceId: 'p', title: 'p', body: 'p', occurredAt: '2020-01-02T00:00:00.000Z' } },
      ];
      await run(ops);
      const receipt = await run(ops);
      expect(receipt.counts).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    } finally {
      pages.createPage = create;
      pages.updatePage = update;
      Object.defineProperty(InMemoryKnowledgeStorage.prototype, 'sequences', sequences);
    }
  });
});

describe('a failed direct page batch', () => {
  it('rolls its timeline placement back with the pages', async () => {
    const { run, timeline } = setup();
    await run([channel, thread('a', '2020-01-02T00:00:00.000Z'), thread('b')]);
    const { storage, page, read } = await timeline();
    const a = (await page('channel/a'))!;
    const b = (await page('channel/b'))!;
    const before = await read();
    const provenance = { author: 'test' } as never;
    await expect(
      storage.applyPageWrites!({
        writes: [
          {
            op: 'update',
            scopeId: a.scopeId,
            id: a.id,
            expectedVersion: a.version,
            occurredAt: new Date('2024-01-01T00:00:00.000Z'),
            provenance,
          },
          { op: 'update', scopeId: b.scopeId, id: b.id, expectedVersion: b.version + 5, name: 'stale', provenance },
        ],
      }),
    ).rejects.toThrow();
    expect((await page('channel/a'))!.occurredAt).toEqual(new Date('2020-01-02T00:00:00.000Z'));
    expect(await read()).toEqual(before);
  });
});

describe('the page store credits a timeline item only to a write that changes it', () => {
  it('singly and in a batch, a repeated time keeps the credit', async () => {
    const { run, timeline } = setup();
    await run([channel]);
    const { storage, page } = await timeline();
    const parent = (await page('channel'))!;
    const time = new Date('2024-04-01T00:00:00.000Z');
    const credit = async () =>
      (await storage.sequences!.listItems({ sequenceId: parent.id, read: 'all', limit: 10 })).items.map(item => [
        item.occurredAt?.toISOString(),
        item.writtenBy,
      ]);
    let child = await storage.createPage({
      parentId: parent.id,
      name: 'child',
      occurredAt: new Date('2024-01-01T00:00:00.000Z'),
      provenance: { author: 'carol' },
    });
    child = await storage.updatePage({
      id: child.id,
      expectedVersion: child.version,
      occurredAt: time,
      provenance: { author: 'alice' },
    });
    child = await storage.updatePage({
      id: child.id,
      expectedVersion: child.version,
      occurredAt: time,
      provenance: { author: 'bob' },
    });
    expect(await credit()).toEqual([[time.toISOString(), 'alice']]);
    const later = new Date('2024-05-01T00:00:00.000Z');
    await storage.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: child.id,
          scopeId: child.scopeId,
          expectedVersion: child.version,
          occurredAt: later,
          provenance: { author: 'dana' },
        },
        {
          op: 'update',
          id: child.id,
          scopeId: child.scopeId,
          expectedVersion: child.version + 1,
          occurredAt: later,
          provenance: { author: 'bob' },
        },
      ],
    });
    expect(await credit()).toEqual([[later.toISOString(), 'dana']]);
  });
});
