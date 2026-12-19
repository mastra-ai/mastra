import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import type { KnowledgeImporterContext } from '../index';
import { Knowledge, KnowledgeImporter, knowledgeMemoryScopes, knowledgePositionBetween } from '../index';
import { agentRunContext } from './agent-run-context';

const scope = 'org:acme';
const definition = {
  strict: true,
  revision: 'v1',
  types: {
    issue: {
      propertiesSchema: {
        type: 'object' as const,
        properties: { count: { type: 'number' as const } },
        required: ['count'],
      },
    },
  },
};
const facts = { schema: 'tickets', type: 'issue', properties: { count: 1 } };
const setup = () =>
  new Knowledge({
    storage: new InMemoryStore(),
    scopes: knowledgeMemoryScopes(),
    tools: true,
    propertySchemas: { tickets: definition },
  });

describe('typed page round trips', () => {
  it('rejects overrides and invalid scoped paths before writing intermediate pages', async () => {
    const kb = setup();
    const tools = kb.createTools();
    const context = agentRunContext('sam', [scope, 'resource:u-acme']);
    const write = (input: Record<string, unknown>) =>
      tools.knowledge_page!.execute!({ op: 'write', ...input } as never, context as never);
    const input = { scope, name: 'Cases/First', ...facts };
    await expect(kb.upsertPage({ ...input, path: 'cases/first', ...{ strict: false } })).rejects.toThrow(/Strictness/);
    await expect(write({ ...input, strict: false })).resolves.toMatchObject({ error: true });
    await expect(write({ ...input, properties: {} })).rejects.toThrow(/count/);
    const store = await kb.getStorage();
    const [home] = await store.getScopesByAddress([scope]);
    if (home) expect((await store.listChildPages({ parentId: home.id, read: 'all' })).pages).toEqual([]);
    await write(input);
    const page = scope + '#Cases/First';
    const read = () => tools.knowledge_read!.execute!({ page } as never, context as never);
    await expect(read()).resolves.toMatchObject({ page: { ...facts, version: 1 } });
    await write({ page, body: 'edited' });
    await expect(write({ page, expectedVersion: 1, properties: { count: 3 } })).rejects.toThrow();
    await expect(
      write({ page, scope: 'resource:u-acme', expectedVersion: 2, properties: { count: 9 } }),
    ).rejects.toThrow(/lives in scope/);
    await write({ page, scope, expectedVersion: 2, properties: { count: 2 } });
    await expect(read()).resolves.toMatchObject({ page: { ...facts, properties: { count: 2 }, version: 3 } });
  });
  it('keeps typed sequence facts separate from scope-guarded item writes', async () => {
    const kb = setup();
    const store = await kb.getStorage();
    const tools = kb.createTools();
    const context = agentRunContext('sam', [scope]);
    await tools.knowledge_page!.execute!(
      { op: 'write', scope, name: 'Log', key: 'log', sequence: { orderBy: 'position' }, ...facts } as never,
      context as never,
    );
    const [root] = await store.getScopesByAddress([scope]);
    const log = await store.getPageByPath({ scopeId: root!.id, path: ['log'], read: 'all' });
    expect(log).toMatchObject(facts);
    const append = (scopeId: string) =>
      store.writeSequenceItems({
        pageId: log!.id,
        read: 'all',
        expect: { scopeId, itemSchema: null },
        write: {
          op: 'upsert',
          items: [
            {
              externalId: 'entry',
              title: 'Entry',
              occurredAt: null,
              body: null,
              links: null,
              properties: null,
              type: null,
              writtenBy: 'agent:sam',
              resolvedSchema: null,
            },
          ],
        },
      });
    await expect(append('wrong')).rejects.toThrow();
    expect((await append(root!.id)).results[0]).toMatchObject({ status: 'created', item: { version: 1 } });
    expect(await store.getPage({ id: log!.id, read: 'all' })).toMatchObject(facts);
  });
  it('requires an exact version, rejects duplicate keys and preserves the page projection on reorder', async () => {
    const kb = setup();
    const store = await kb.getStorage();
    const create = async (path: string) => (await kb.upsertPage({ scope, path, name: path, ...facts })).page;
    const parent = await create('queue');
    await store.sequences!.markSequence({ pageId: parent.id, orderBy: 'position' });
    const a = await create('queue/a'),
      b = await create('queue/b');
    const move = { scope, path: 'queue/b', parent: 'queue', position: knowledgePositionBetween(undefined, a.position) };
    await expect(kb.movePage(move)).rejects.toThrow(/expected/);
    await expect(kb.movePage({ ...move, expected: b, position: '0' })).rejects.toThrow();
    await expect(kb.movePage({ ...move, expected: b, position: a.position })).rejects.toThrow();
    const result = await kb.movePage({ ...move, expected: b });
    expect(result).toMatchObject({ ...facts, id: b.id, position: move.position });
    await expect(kb.movePage({ ...move, expected: b })).rejects.toThrow();
    const replacement = { scope, path: 'queue/a', name: 'queue/a', expected: a, properties: { count: 2 } };
    await kb.upsertPage(replacement);
    await expect(kb.upsertPage(replacement)).rejects.toThrow();
    expect(await store.getPage({ id: a.id, read: 'all' })).toMatchObject({ properties: { count: 2 } });
    const { items } = await store.sequences!.listItems({ sequenceId: parent.id, read: 'all', limit: 10 });
    expect(items.map(i => i.pageId)).toEqual([b.id, a.id]);
    const feed = await create('feed');
    await store.sequences!.markSequence({ pageId: feed.id, orderBy: 'timeline' });
    await expect(kb.movePage({ ...move, parent: 'feed', expected: result })).rejects.toThrow(/position sequence/);
  });
  it('validates importer facts before path creation and on repeat flushes', async () => {
    let count = 0;
    class Issues extends KnowledgeImporter({
      id: 'issues',
      label: 'Issues',
      propertySchemas: { tickets: definition },
    }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        const item = { ...facts, body: '', title: 'Issue' };
        await ctx.items.upsert({ ...item, sourceId: 'bad', path: ['missing', 'bad'], properties: {} });
        if (!count) return;
        await ctx.items.upsert({ ...item, sourceId: 'good', path: ['good'], properties: { count } });
      }
    }
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'org:$id': {} },
      importers: [new Issues({ id: 'items', target: scope + '#feed' })],
    });
    const store = await kb.getStorage();
    expect((await kb.importers!.run('items')).refused).toMatchObject([{ sourceId: 'bad', reason: 'invalid' }]);
    const [root] = await store.getScopesByAddress([scope]);
    expect(await store.getPageByPath({ scopeId: root!.id, path: ['feed'], read: 'all' })).toBeFalsy();
    expect((await store.importers!.getBinding('items'))?.anchorPageId).toBeFalsy();
    for (count of [1, 2]) {
      const result = await kb.importers!.run('items');
      expect(result.refused).toMatchObject([{ sourceId: 'bad', reason: 'invalid' }]);
      const [home] = await store.getScopesByAddress([scope]);
      const get = (key: string) => store.getPageByPath({ scopeId: home!.id, path: ['feed', key], read: 'all' });
      expect(await get('missing')).toBeFalsy();
      expect(await get('good')).toMatchObject({ schema: 'issues/tickets', type: 'issue', properties: { count } });
    }
  });
  it('rejects unsupported saves and reserved qualified configuration keys', async () => {
    class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed', propertySchemas: { tickets: definition } }) {
      async import() {
        throw new Error('unexpected run');
      }
    }
    const options = {
      storage: new InMemoryStore(),
      scopes: { 'org:$id': {} },
      importers: [new Feed({ id: 'items', target: scope + '#feed' })],
    };
    expect(
      () => new Knowledge({ ...options, propertySchemas: { 'feed/tickets': { ...definition, revision: 'other' } } }),
    ).toThrow(/feed\/tickets/);
    const kb = new Knowledge(options);
    const store = await kb.getStorage();
    Object.defineProperty(store, 'sequences', { value: undefined });
    await expect(kb.importers!.run('items')).rejects.toThrow(/does not support importer schema persistence/);
  });
  it('does not rebuild a deleted target for an invalid-only flush', async () => {
    let valid = true;
    class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed', propertySchemas: { tickets: definition } }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({
          ...facts,
          sourceId: valid ? 'item' : 'invalid',
          path: ['item'],
          body: '',
          title: 'Item',
          properties: valid ? facts.properties : {},
        });
      }
    }
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'org:$id': {} },
      importers: [new Feed({ id: 'items', target: scope + '#feed' })],
    });
    const store = await kb.getStorage();
    expect((await kb.importers!.run('items')).refused).toHaveLength(0);
    const [home] = await store.getScopesByAddress([scope]);
    const get = (path: string[]) => store.getPageByPath({ scopeId: home!.id, path, read: 'all' });
    for (const path of [['feed', 'item'], ['feed']]) {
      const page = (await get(path))!;
      await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'user:alex' });
    }
    const anchor = async () => (await store.importers!.getBinding('items'))!.anchorPageId;
    const previous = await anchor();
    expect(previous).toBeTruthy();
    valid = false;
    expect((await kb.importers!.run('items')).refused).toHaveLength(1);
    expect(await get(['feed'])).toBeFalsy();
    expect(await anchor()).toBe(previous);
  });
  it('leaves a strict target unbound after complete refusal', async () => {
    const replayed: string[] = [];
    class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed', propertySchemas: { tickets: definition } }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({ sourceId: 'item', body: '', title: 'Item' });
      }
      async replay(ctx: KnowledgeImporterContext<Record<string, never>, never>, records: { sourceId: string }[]) {
        for (const { sourceId } of records) {
          replayed.push(sourceId);
          await ctx.items.upsert({ sourceId, body: '', title: 'Item', ...facts });
        }
      }
    }
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'org:$id': {} },
      importers: [new Feed({ id: 'items', target: scope + '#feed' })],
    });
    const { page } = await kb.upsertPage({ scope, path: 'feed', name: 'Feed', requireStrictPages: true });
    const store = await kb.getStorage();
    const anchor = async () => (await store.importers!.getBinding('items'))!.anchorPageId;
    expect((await kb.importers!.run('items')).refused).toHaveLength(1);
    expect(await anchor()).toBeFalsy();
    await expect(kb.importers!.run('items', { replay: [{ sourceId: 'item' }] })).resolves.toMatchObject({
      refused: [],
    });
    expect(replayed).toEqual(['item']);
    expect((await store.listChildPages({ parentId: page.id, read: 'all' })).pages).toMatchObject([
      { ...facts, schema: 'feed/tickets' },
    ]);
    expect(await anchor()).toBe(page.id);
  });
  it('refuses an untyped folder inside strict collections during an ordinary flush', async () => {
    class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed' }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({ sourceId: 'bad', path: ['strict', 'folder', 'bad'], body: '', title: 'Bad' });
        await ctx.items.upsert({ sourceId: 'good', path: ['good'], body: '', title: 'Good' });
      }
    }
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'org:$id': {} },
      importers: [new Feed({ id: 'items', target: scope + '#feed' })],
    });
    const { page } = await kb.upsertPage({ scope, path: 'feed/strict', name: 'Strict', requireStrictPages: true });
    const result = await kb.importers!.run('items');
    expect(result.refused).toMatchObject([{ sourceId: 'bad', reason: 'invalid' }]);
    const store = await kb.getStorage();
    expect(await store.getPageByPath({ scopeId: page.scopeId, path: ['feed', 'good'], read: 'all' })).toBeTruthy();
  });
  it('refuses implicit folders under a strict target without losing a valid sibling', async () => {
    class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed', propertySchemas: { tickets: definition } }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({ sourceId: 'bad', path: ['folder', 'bad'], body: '', title: 'Bad' });
        await ctx.items.upsert({ ...facts, sourceId: 'good', path: ['good'], body: '', title: 'Good' });
      }
    }
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'org:$id': {} },
      importers: [new Feed({ id: 'items', target: scope + '#feed' })],
    });
    await kb.upsertPage({ scope, path: 'feed', name: 'Feed', requireStrictPages: true });
    const result = await kb.importers!.run('items');
    expect(result.refused).toMatchObject([{ sourceId: 'bad', reason: 'invalid' }]);
    const store = await kb.getStorage();
    const [home] = await store.getScopesByAddress([scope]);
    const get = (key: string) => store.getPageByPath({ scopeId: home!.id, path: ['feed', key], read: 'all' });
    expect(await get('folder')).toBeFalsy();
    expect(await get('good')).toMatchObject({ schema: 'feed/tickets' });
  });
});
