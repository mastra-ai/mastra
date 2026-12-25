import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { MastraCompositeStore } from '@mastra/core/storage';
import type { KnowledgeStorage } from '@mastra/core/storage';
import { noopObserve } from '@mastra/core/tools';
import { expect, it } from 'vitest';

export function createKnowledgePageAccessTests(
  createStore: () => KnowledgeStorage | Promise<KnowledgeStorage>,
  explain: () => Promise<string>,
) {
  it('avoids a plain row scan when checking for page records', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const storage = new MastraCompositeStore({ id: 'plans', domains: { knowledge: store } });
    const kb = new Knowledge({ storage, scopes: knowledgeMemoryScopes() });
    const plans = [];
    let n = 0;
    for (const size of [64, 256]) {
      while (n < size) {
        const path = `plain-${++n}`;
        await kb.upsertPage({ scope: 'resource:other', path, name: path, body: 'x'.repeat(1500) });
      }
      plans.push(await explain());
    }
    for (const plan of plans) expect.soft(plan).toMatch(/idx_kpages_record|mastra_knowledge_pages_record_idx/);
  });

  it('invalidates a plain read when the first page record is created', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const scope = 'resource:lab';
    const storage = new MastraCompositeStore({ id: 'activation', domains: { knowledge: store } });
    const kb = new Knowledge({
      storage,
      scopes: knowledgeMemoryScopes(),
      propertySchemas: { records: { types: { sealed: { label: 'Private', sensitive: true } } } },
    });
    await kb.upsertPage({ scope, path: 'ordinary', name: 'Ordinary' });
    const read = await kb.readScopeFor([scope]);
    expect(read).toMatchObject({ plainPagesOnly: true });
    expect((await store.listPages({ read, limit: 1 })).pages).toHaveLength(1);
    await kb.upsertPage({ scope, path: 'restricted', name: 'Restricted', schema: 'records', type: 'sealed' });
    await expect(store.listPages({ read, limit: 2 })).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
  });

  it('returns fresh scoped refs after committed moves and merges', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const scope = 'resource:lab';
    const storage = new MastraCompositeStore({ id: 'refs', domains: { knowledge: store } });
    const kb = new Knowledge({ storage, tools: true, scopes: knowledgeMemoryScopes() });
    const { page: source } = await kb.upsertPage({ scope, path: 'source', name: 'Source' });
    const { page: target } = await kb.upsertPage({ scope, path: 'target', name: 'Target' });
    const { page: other } = await kb.upsertPage({ scope, path: 'other', name: 'Other' });
    const tool = kb.createTools({ principals: [scope] }).knowledge_page!;
    const call = (args: object) => tool.execute!(args as never, { observe: noopObserve });
    await expect(call({ op: 'move', scope, page: source.id, parent: target.id })).resolves.toMatchObject({
      page: { ref: scope + '#target/source' },
    });
    await expect(call({ op: 'merge', page: other.id, into: target.id })).resolves.toMatchObject({
      page: { ref: scope + '#target' },
    });
  });

  it('rechecks authorization and placement on cursor replay and concurrent moves', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const scope = 'resource:lab';
    const storage = new MastraCompositeStore({ id: 'placement', domains: { knowledge: store } });
    const kb = new Knowledge({ storage, tools: true, scopes: knowledgeMemoryScopes() });
    const { page: source } = await kb.upsertPage({ scope, path: 'source', name: 'Source' });
    const { page: target } = await kb.upsertPage({ scope, path: 'target', name: 'Target' });
    const reader = async (principals: string[], cursor?: string) =>
      store.listPages({ read: await kb.readScopeFor(principals), limit: 1, cursor });
    const first = await reader([scope]);
    expect(first.pages).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    expect((await reader([scope], first.nextCursor)).pages).toHaveLength(1);
    const revoked = ['resource:other'];
    expect((await reader(revoked, first.nextCursor)).pages).toEqual([]);
    expect(await store.getPage({ id: source.id, read: await kb.readScopeFor(revoked) })).toBeNull();
    const guard = { rows: [source, target], descendants: 0 };
    const move = () =>
      store.movePage({
        guard,
        id: source.id,
        parentId: target.id,
        expectedVersion: source.version,
        provenance: { author: 'host' },
      });
    const { page: changed } = await kb.upsertPage({ scope, path: 'target', name: 'Changed' });
    await expect(move()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    guard.rows = [source, changed];
    const { page: child } = await kb.upsertPage({ scope, path: 'source/new', name: 'Added' });
    await expect(move()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect(await store.getPage({ id: source.id, read: 'all' })).toMatchObject({
      version: source.version,
      parentId: source.parentId,
    });
    guard.rows.push(child);
    guard.descendants = 1;
    expect((await move()).parentId).toBe(target.id);
  });

  it('persists independently revocable discovery edges through reinitialization', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const routes = store.routes!;
    const first = { id: 'one', sourceId: 'start', targetId: 'end' };
    const second = { ...first, id: 'two', sourceId: 'alternate' };
    await routes.publish(first);
    await routes.publish(second);
    await store.init();
    expect(await routes.list()).toEqual(expect.arrayContaining([first, second]));
    await routes.remove(first.id);
    await store.init();
    expect(await routes.list()).toEqual([second]);
    await store.dangerouslyClearAll();
    expect(await routes.list()).toEqual([]);
  });

  it('excludes unpublished scopes before limiting name matches', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const storage = new MastraCompositeStore({ id: 'route-names', domains: { knowledge: store } });
    const kb = new Knowledge({
      storage,
      scopes: {
        ...knowledgeMemoryScopes(),
        'docs:$id': { discovery: 'routes', access: [{ principal: 'self', role: 'owner' }] },
      },
    });
    const { page } = await kb.upsertPage({ scope: 'resource:lab', path: 'guide', name: 'Guide' });
    const principals = ['resource:lab'];
    for (let i = 0; i < 6; i++) {
      const address = `docs:team${i}`;
      principals.push(address);
      await store.materializeScope({ address, declaration: 'docs:$id', name: 'Guide', provenance: { author: 'host' } });
    }
    const [target] = await store.getScopesByAddress(['docs:team0']);
    await store.addPinAudience({ pageId: target!.id, kind: 'list', audience: ['resource:lab'], createdBy: 'host' });
    const pins = async () =>
      store.listPins({ read: await kb.readScopeFor(principals), audience: ['resource:lab'], count: true, limit: 1 });
    const edge = await kb.publishRoute({ principals, sourceId: page.id, targetId: target!.id });
    expect(await pins()).toMatchObject({ total: 1, pins: [{ pageId: target!.id }] });
    const captured = await kb.readScopeFor(principals);
    await kb.removeRoute({ id: edge.id, principals });
    await expect(
      store.listPins({ read: captured, audience: ['resource:lab'], count: true, limit: 1 }),
    ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect(await pins()).toMatchObject({ total: 0, pins: [] });
    const read = await kb.readScopeFor(principals);
    const first = await store.findPagesByName({ read: 'all', name: 'Guide', limit: 1 });
    expect(first[0]?.isScope).toBe(true);
    if (store.findPagesByNames) {
      const batch = await store.findPagesByNames({ read, names: ['Guide'], limit: 1 });
      expect(batch.Guide?.map(match => match.id)).toEqual([page.id]);
    }
    const found = await store.findPagesByName({ read, name: 'Guide', limit: 1 });
    expect(found.map(match => match.id)).toEqual([page.id]);
    const scoped = await store.findPagesByName({ read, name: 'Guide', scopeId: page.scopeId, limit: 1 });
    expect(scoped.map(match => match.id)).toEqual([page.id]);
  });

  it('filters hidden records before page limits, counts, search, and pin delivery after restart', async () => {
    const store = await createStore();
    await store.init();
    await store.dangerouslyClearAll();
    const scope = 'resource:lab';
    const storage = new MastraCompositeStore({ id: 'page-access', domains: { knowledge: store } });
    const open = () =>
      new Knowledge({
        storage,
        tools: true,
        scopes: {
          ...knowledgeMemoryScopes(),
          'resource:$resourceId': { access: [{ principal: 'self', role: 'editor' }] },
        },
        propertySchemas: { records: { types: { secret: { label: 'Private', sensitive: true } } } },
        pinnedContext: { maxPins: 1 },
      });
    const kb = open();
    const { page: hidden } = await kb.upsertPage({
      scope,
      path: 'aaa',
      name: 'AAA restricted',
      body: 'quartz private',
      schema: 'records',
      type: 'secret',
    });
    const { page: child } = await kb.upsertPage({ scope, path: 'aaa/child', name: 'AAA child', body: 'quartz child' });
    const { page: visible } = await kb.upsertPage({ scope, path: 'zzz', name: 'ZZZ public', body: 'quartz public' });
    for (const page of [visible, hidden, child])
      await store.addPinAudience({ pageId: page.id, audience: [scope], createdBy: 'host' });
    await store.init();
    const current = open();
    const read = await current.readScopeFor([scope]);
    const first = await store.listPages({ read, limit: 1 });
    expect(first.pages.map(p => p.id)).toEqual([visible.id]);
    expect(first.nextCursor).toBeUndefined();
    expect((await store.countChildPages({ read, parentIds: [visible.scopeId] }))[visible.scopeId]).toBe(1);
    const hits = await store.searchPages({ read, query: 'quartz', limit: 1 });
    expect(hits.map(h => h.page.id)).toEqual([visible.id]);
    const pins = JSON.stringify(await current.getPinnedContext({ principals: [scope] }));
    expect(pins).toContain('quartz public');
    expect(pins).not.toMatch(/private|AAA|quartz child/);
    expect(await store.getPage({ id: child.id, read })).toBeNull();
    expect(await store.getPage({ id: child.id, read: 'all' })).toMatchObject({ id: child.id });
    const seq = store.sequences;
    const sequenceId = visible.id;
    if (seq) {
      await seq.markSequence({ pageId: sequenceId });
      await seq.upsertItem({
        resolvedSchema: null,
        sequenceId,
        externalId: 'item',
        writtenBy: 'importer:example',
        occurredAt: new Date(),
        body: 'quartz message',
      });
    }
    const id = (await seq?.listItems({ sequenceId, read, limit: 1 }))?.items[0]?.id;
    if (seq) expect(id).toBeTruthy();
    const original = store.getPages.bind(store);
    let interrupted = false;
    store.getPages = async input => {
      if (!interrupted && input.read === 'all') {
        interrupted = true;
        await kb.movePage({ scope, path: 'zzz', parent: 'aaa' });
      }
      return original(input);
    };
    try {
      await expect(store.getPage({ id: visible.id, read })).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    } finally {
      store.getPages = original;
    }
    expect(interrupted).toBe(true);
    if (seq && id) {
      const conflict = { name: 'KnowledgeConflictError' };
      await expect(seq.getItem({ sequenceId, id, read })).rejects.toMatchObject(conflict);
      await expect(seq.listItems({ sequenceId, read, limit: 1 })).rejects.toMatchObject(conflict);
      await expect(seq.searchItems({ query: 'quartz', read, limit: 1 })).rejects.toMatchObject(conflict);
      await expect(seq.listSequenceSummaries({ pageIds: [sequenceId], read })).rejects.toMatchObject(conflict);
    }
    await expect(store.getPage({ id: visible.id, read })).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    await expect(store.listPages({ read, limit: 1 })).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect(await store.getPage({ id: visible.id, read: await current.readScopeFor([scope]) })).toBeNull();
  });
}
