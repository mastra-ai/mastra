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
    await write({ page, expectedVersion: 2, properties: { count: 2 } });
    await expect(read()).resolves.toMatchObject({ page: { ...facts, properties: { count: 2 }, version: 3 } });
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
    const { items } = await store.sequences!.listItems({ sequenceId: parent.id, read: 'all', limit: 10 });
    expect(items.map(i => i.pageId)).toEqual([b.id, a.id]);
    const feed = await create('feed');
    await store.sequences!.markSequence({ pageId: feed.id, orderBy: 'timeline' });
    await expect(kb.movePage({ ...move, parent: 'feed', expected: result })).rejects.toThrow(/position sequence/);
  });
  it('validates importer facts before path creation and on repeat flushes', async () => {
    let count = 1;
    class Issues extends KnowledgeImporter({
      id: 'issues',
      label: 'Issues',
      propertySchemas: { tickets: definition },
    }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        const item = { ...facts, schema: 'issues/tickets', body: '', title: 'Issue' };
        await ctx.items.upsert({ ...item, sourceId: 'bad', path: ['missing', 'bad'], properties: {} });
        await ctx.items.upsert({ ...item, sourceId: 'good', path: ['good'], properties: { count } });
      }
    }
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: { 'org:$id': {} },
      importers: [new Issues({ id: 'items', target: scope + '#feed' })],
    });
    const store = await kb.getStorage();
    for (count of [1, 2]) {
      const result = await kb.importers!.run('items');
      expect(result.refused).toMatchObject([{ sourceId: 'bad', reason: 'invalid' }]);
      const [home] = await store.getScopesByAddress([scope]);
      const get = (key: string) => store.getPageByPath({ scopeId: home!.id, path: ['feed', key], read: 'all' });
      expect(await get('missing')).toBeFalsy();
      expect(await get('good')).toMatchObject({ schema: 'issues/tickets', type: 'issue', properties: { count } });
    }
  });
});
