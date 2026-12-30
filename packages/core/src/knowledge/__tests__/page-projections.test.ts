import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

describe('page projections', () => {
  it('batches ancestry across siblings for a scoped tool call', async () => {
    const scope = 'resource:lab';
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      tools: true,
      scopes: knowledgeMemoryScopes(),
      propertySchemas: { records: { types: { entry: { label: 'Entry' } } } },
    });
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({
      scope,
      path: 'root',
      name: 'Root',
      schema: 'records',
      type: 'entry',
      body: 'visible marker',
    });
    for (let i = 0; i < 32; i++) await kb.upsertPage({ scope, path: `root/child${i}`, name: `Child ${i}` });
    const single = vi.spyOn(store, 'getPageParents');
    const bulk = vi.spyOn(store, 'getPages');
    const tool = kb.createTools({ principals: [scope] }).knowledge_read!;
    const output = await tool.execute!({ page: page.id } as never, {} as never);
    expect(JSON.stringify(output)).toContain('visible marker');
    expect(single.mock.calls.length).toBeLessThan(5);
    expect(bulk.mock.calls.length).toBeLessThan(5);
  });

  it('keeps legacy plain reads but rejects unsupported protected projections', async () => {
    const storage = new InMemoryStore();
    const kb = new Knowledge({ storage, scopes: knowledgeMemoryScopes() });
    const store = await kb.getStorage();
    const scope = 'resource:lab';
    const { page } = await kb.upsertPage({ scope, path: 'plain', name: 'Plain' });
    const capabilities = store.getCapabilities();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({
      ...capabilities,
      pageRecordsV1: false,
      pageProjectionsV1: false,
    });
    vi.spyOn(store, 'usePlainPageFilter').mockReturnValue(false);
    expect(await store.getPage({ id: page.id, read: await kb.readScopeFor([scope]) })).toMatchObject({ id: page.id });
    const protectedKB = new Knowledge({
      storage,
      scopes: {
        ...knowledgeMemoryScopes(),
        'resource:$resourceId': { pageTypeAccess: { 'records:ticket': { access: [] } } },
      },
    });
    await expect(protectedKB.readScopeFor([scope])).rejects.toThrow(/page projections/);
    // A store can keep page types without filtering by them, as the hosted service does.
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...capabilities, pageProjectionsV1: false });
    expect(await kb.readScopeFor([scope])).toEqual({ addresses: [scope], children: [], prefixes: [] });
    await expect(protectedKB.readScopeFor([scope])).rejects.toThrow(/page projections/);
  });

  it('reads and changes pages on a store without page filters when no rules are declared', async () => {
    const storage = new InMemoryStore();
    const scope = 'resource:lab';
    const kb = new Knowledge({
      storage,
      tools: { read: true, write: true },
      scopes: knowledgeMemoryScopes(),
      propertySchemas: { records: { types: { ticket: { label: 'Ticket' } } } },
    });
    const store = await kb.getStorage();
    const ticket = { scope, schema: 'records', type: 'ticket' };
    const { page: folder } = await kb.upsertPage({ scope, path: 'folder', name: 'Folder' });
    const { page: a } = await kb.upsertPage({ ...ticket, path: 'a', name: 'A', body: 'needle' });
    const { page: b } = await kb.upsertPage({ scope, path: 'b', name: 'B' });
    vi.spyOn(store, 'getCapabilities').mockReturnValue({
      ...store.getCapabilities(),
      pageProjectionsV1: false,
      pagePlacementGuard: false,
    });
    const tools = kb.createTools({ principals: [scope] });
    const call = (name: string, input: unknown) => tools[name]!.execute!(input as never, {} as never);
    expect(JSON.stringify(await call('knowledge_read', { page: a.id }))).toContain('needle');
    expect(JSON.stringify(await call('knowledge_search', { query: 'needle' }))).toContain(a.id);
    await call('knowledge_page', { op: 'move', page: a.id, scope, parent: folder.id });
    expect(await store.getPage({ id: a.id, read: 'all' })).toMatchObject({ parentId: folder.id });
    await call('knowledge_page', { op: 'merge', page: b.id, into: folder.id });
    expect(await store.getPage({ id: b.id, read: 'all' })).toMatchObject({ mergedInto: folder.id });
  });

  it('keeps pages below ten levels readable under page-type rules', async () => {
    const scope = 'resource:lab';
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      tools: true,
      scopes: {
        ...knowledgeMemoryScopes(),
        'resource:$resourceId': {
          access: [{ principal: 'self', role: 'owner' }],
          pageTypeAccess: { 'records:sealed': { inheritAccess: false, access: [] } },
        },
      },
      propertySchemas: { records: { types: { sealed: { label: 'Sealed' } } } },
    });
    const path = (depth: number) => Array.from({ length: depth }, (_, i) => `p${i}`).join('/');
    for (let depth = 1; depth <= 14; depth++)
      await kb.upsertPage({ scope, path: path(depth), name: `P${depth}`, body: depth === 14 ? 'deepest' : '' });
    await kb.upsertPage({
      scope,
      path: 'sealed',
      name: 'S',
      schema: 'records',
      type: 'sealed',
      body: 'deepest sealed',
    });
    const tools = kb.createTools({ principals: [scope] });
    const found = JSON.stringify(await tools.knowledge_search!.execute!({ query: 'deepest' } as never, {} as never));
    expect(found).toContain('P14');
    expect(found).not.toContain('sealed');
  });

  it('recomputes pins, counts and search results when a reader loses access', async () => {
    const scope = 'resource:lab';
    const storage = new InMemoryStore();
    const open = (role: 'owner' | 'viewer') =>
      new Knowledge({
        storage,
        tools: true,
        pinnedContext: { maxPins: 2 },
        scopes: { ...knowledgeMemoryScopes(), 'resource:$resourceId': { access: [{ principal: 'self', role }] } },
        propertySchemas: { records: { types: { sealed: { label: 'Private', sensitive: true } } } },
      });
    const owner = open('owner');
    const store = await owner.getStorage();
    const { page: hidden } = await owner.upsertPage({
      scope,
      path: 'a',
      name: 'A',
      schema: 'records',
      type: 'sealed',
      body: 'needle privateMarker',
    });
    const { page: visible } = await owner.upsertPage({ scope, path: 'b', name: 'B', body: 'needle publicMarker' });
    for (const page of [hidden, visible])
      await store.addPinAudience({ pageId: page.id, audience: [scope], createdBy: 'host' });
    const principals = [scope];
    expect(JSON.stringify(await owner.getPinnedContext({ principals }))).toContain('privateMarker');
    const viewer = open('viewer');
    const read = await viewer.readScopeFor(principals);
    const pins = JSON.stringify(await viewer.getPinnedContext({ principals }));
    expect(pins).toContain('publicMarker');
    expect(pins).not.toContain('privateMarker');
    const list = await store.listPages({ read, limit: 1 });
    expect(list.pages.map(p => p.id)).toEqual([visible.id]);
    expect(list.nextCursor).toBeFalsy();
    expect(await store.countChildPages({ parentIds: [visible.scopeId], read })).toEqual({ [visible.scopeId]: 1 });
    const tools = viewer.createTools({ principals });
    for (const [name, input] of [
      ['knowledge_search', { query: 'needle', limit: 1 }],
      ['knowledge_activity', { since: '2020-01-01' }],
      ['knowledge_list', { from: scope }],
    ] as const) {
      const output = JSON.stringify(await tools[name]!.execute!(input as never, {} as never));
      expect(output).not.toContain(hidden.id);
      expect(output).not.toContain('privateMarker');
      expect(output).toContain(name === 'knowledge_search' ? 'publicMarker' : 'B');
    }
  });
});
