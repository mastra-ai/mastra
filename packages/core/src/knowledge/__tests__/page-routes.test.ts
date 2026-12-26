import { describe, expect, it, vi } from 'vitest';
import { MastraCompositeStore } from '../../storage';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { listKnowledgeTreeChildren, readKnowledgePage } from '../explorer-pages';
import { Knowledge } from '../index';
import { agentRunContext } from './agent-run-context';

async function fixture() {
  const storage = new InMemoryStore();
  const home = 'resource:lab',
    target = 'docs:lab';
  const principals = [home, target];
  const open = (routes = true) =>
    new Knowledge({
      storage,
      tools: true,
      scopes: {
        ...knowledgeMemoryScopes(),
        'docs:$id': {
          ...(routes ? { discovery: 'routes' as const } : {}),
          access: [{ principal: 'self', role: 'owner' }],
        },
      },
    });
  const kb = open();
  const create = async (scope: string, path: string) =>
    (await kb.upsertPage({ scope, path, name: path, body: path })).page;
  const start = await create(home, 'start'),
    alt = await create(home, 'alt'),
    a = await create(target, 'A'),
    b = await create(target, 'B'),
    child = await create(target, 'A/child');
  const call = (name: string, input: object, instance = kb, held = principals) =>
    instance.createTools()[name]!.execute!(input as never, agentRunContext('sam', held) as never);
  const list = async (instance = kb, held = principals) =>
    JSON.stringify(await call('knowledge_list', {}, instance, held));
  const publish = (sourceId: string, targetId: string) => kb.publishRoute({ principals, sourceId, targetId });
  return { home, target, principals, kb, open, start, alt, a, b, child, call, list, publish };
}

describe('published discovery routes', () => {
  it.each(['listing', 'pins'])('checks publication identities during %s delivery', async surface => {
    const { kb, home, target, principals, start, alt, a, publish, call } = await fixture();
    const store = await kb.getStorage();
    await store.addPinAudience({ pageId: a.scopeId, kind: 'list', audience: [home], createdBy: 'host' });
    const first = await publish(start.id, a.scopeId);
    const second = await publish(alt.id, a.scopeId);
    const read = await kb.readScopeFor(principals);
    const pins = (access: typeof read) => store.listPins({ read: access, audience: [home], count: true, limit: 1 });
    const project = async () =>
      surface === 'listing' ? call('knowledge_list', {}) : pins(await kb.readScopeFor(principals));
    const marker = surface === 'listing' ? target : a.scopeId;
    const interrupt = async (id: string) => {
      const list = store.listPages.bind(store);
      const spy = vi.spyOn(store, 'listPages').mockImplementationOnce(async input => {
        await store.routes!.remove(id);
        return list(input);
      });
      try {
        return await project();
      } finally {
        spy.mockRestore();
      }
    };
    expect(JSON.stringify(await interrupt(first.id))).toContain(marker);
    expect((await pins(read)).total).toBe(1);
    await expect(interrupt(second.id)).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    await expect(pins(read)).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect(JSON.stringify(await project())).not.toContain(marker);
    await expect(call('knowledge_read', { page: a.id })).resolves.toMatchObject({ page: { id: a.id } });
  });
  it('checks intermediate route placement when delivering pins from a captured scope', async () => {
    const { kb, home, principals, start, alt, a, publish } = await fixture();
    const store = await kb.getStorage();
    const { page } = await kb.upsertPage({ scope: home, path: 'start/inside', name: 'Inside' });
    await publish(page.id, a.scopeId);
    await store.addPinAudience({ pageId: a.scopeId, kind: 'list', audience: [home], createdBy: 'host' });
    const read = await kb.readScopeFor(principals);
    const pins = () => store.listPins({ read, audience: [home], count: true, limit: 1 });
    expect((await pins()).total).toBe(1);
    await kb.movePage({ scope: home, path: 'start', parent: alt.key!, expected: start, allowVisibilityChange: true });
    await expect(pins()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
  });
  it.each(['listing', 'pins'])('rejects a route source move during %s projection', async surface => {
    const { kb, home, target, start, a, publish, principals, call } = await fixture();
    const store = await kb.getStorage();
    const reader = new Knowledge({
      storage: new MastraCompositeStore({ id: 'viewer', domains: { knowledge: store } }),
      tools: true,
      scopes: {
        ...knowledgeMemoryScopes(),
        'resource:$resourceId': { access: [{ principal: 'self', role: 'editor' }] },
        'docs:$id': { discovery: 'routes', access: [{ principal: 'self', role: 'viewer' }] },
      },
      propertySchemas: { records: { types: { sealed: { label: 'Private', sensitive: true } } } },
    });
    await reader.upsertPage({ scope: home, path: 'sealed', name: 'Private', schema: 'records', type: 'sealed' });
    await publish(start.id, a.scopeId);
    await store.addPinAudience({ pageId: a.scopeId, kind: 'list', audience: [home], createdBy: 'host' });
    const project = async () =>
      surface === 'listing'
        ? call('knowledge_list', {}, reader)
        : store.listPins({ read: await reader.readScopeFor(principals), audience: [home], count: true, limit: 1 });
    const marker = surface === 'listing' ? target : a.scopeId;
    expect(JSON.stringify(await project())).toContain(marker);
    const list = store.listPages.bind(store);
    const spy = vi.spyOn(store, 'listPages').mockImplementationOnce(async input => {
      await reader.movePage({
        scope: home,
        path: 'start',
        parent: 'sealed',
        expected: start,
        allowVisibilityChange: true,
      });
      return list(input);
    });
    try {
      await expect(project()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    } finally {
      spy.mockRestore();
    }
    expect(JSON.stringify(await project())).not.toContain(marker);
  });
  it('drops a moved descendant from an outstanding listing but preserves exact reads', async () => {
    const { kb, principals, start, a, target, child, publish, call } = await fixture();
    const store = await kb.getStorage();
    await publish(start.id, a.id);
    const read = await kb.readScopeFor(principals);
    const list = async () => (await store.listPages({ read, limit: 20 })).pages.map(page => page.id);
    expect(await list()).toContain(child.id);
    await kb.movePage({ scope: target, path: 'A/child', parent: 'B', expected: child, allowVisibilityChange: true });
    expect(await list()).not.toContain(child.id);
    await expect(call('knowledge_read', { page: child.id })).resolves.toMatchObject({ page: { id: child.id } });
  });
  it('removes a stored scope listing pin when its route is withdrawn', async () => {
    const { kb, home, principals, publish, start, a } = await fixture();
    const store = await kb.getStorage();
    await store.addPinAudience({ pageId: a.scopeId, kind: 'list', audience: [home], createdBy: 'host' });
    const pins = async () =>
      store.listPins({ read: await kb.readScopeFor(principals), audience: [home], count: true, limit: 1 });
    const edge = await publish(start.id, a.scopeId);
    expect(await pins()).toMatchObject({ total: 1, pins: [{ pageId: a.scopeId }] });
    await kb.removeRoute({ id: edge.id, principals });
    expect(await pins()).toMatchObject({ total: 0, pins: [] });
  });
  it('keeps legacy enumeration but never seeds a route from a held address or direct read', async () => {
    const { target, open, a, call, list } = await fixture();
    expect(await list(open(false))).toContain(target);
    expect(await list()).not.toContain(target);
    await expect(call('knowledge_read', { page: a.id })).resolves.toMatchObject({ page: { body: 'A' } });
    for (const page of [target, target + '#A', 'A'])
      await expect(call('knowledge_read', { page })).rejects.toThrow(/not found/);
    expect(await list()).not.toContain(a.id);
  });
  it('rechecks captured publications for explorer roots without ordinary pages', async () => {
    const { kb } = await fixture();
    const store = await kb.getStorage();
    const principals = ['resource:empty', 'docs:empty', 'docs:other'];
    for (const address of principals)
      await store.materializeScope({
        address,
        declaration: address.startsWith('docs:') ? 'docs:$id' : 'resource:$resourceId',
        name: address,
        provenance: { author: 'host' },
      });
    const scopes = await store.getScopesByAddress(principals);
    const [sourceId, targetId, otherId] = principals.map(address => scopes.find(page => page.address === address)!.id);
    const edge = await kb.publishRoute({ principals, sourceId, targetId });
    const read = await kb.readScopeFor(principals);
    const roots = () => listKnowledgeTreeChildren(store, { parentId: null, read });
    expect((await roots()).pages.map(page => page.id)).toContain(targetId);
    await kb.removeRoute({ id: edge.id, principals });
    await expect(roots()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    await store.routes!.publish({ ...edge, targetId: otherId });
    await expect(roots()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    await store.routes!.remove(edge.id);
    await store.routes!.publish({ ...edge, sourceId: otherId });
    await expect(roots()).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
  });
  it('keeps unpublished scope roots out of the explorer and refreshes discovery after removal', async () => {
    const { kb, principals, target, a, start, publish } = await fixture();
    const store = await kb.getStorage();
    const roots = async () => {
      const read = await kb.readScopeFor(principals);
      return JSON.stringify(await listKnowledgeTreeChildren(store, { parentId: null, read }));
    };
    expect(await roots()).not.toContain(target);
    const edge = await publish(start.id, a.scopeId);
    expect(await roots()).toContain(target);
    await kb.removeRoute({ id: edge.id, principals });
    expect(await roots()).not.toContain(target);
  });
  it('retains depth, counts and roles and separates direct reads from related scopes', async () => {
    const { kb, home, principals, start, a, publish, call } = await fixture();
    const store = await kb.getStorage();
    const view = async () => readKnowledgePage(store, { pageId: a.id, read: await kb.readScopeFor(principals) });
    const edge = await publish(start.id, a.id);
    const listing = await call('knowledge_list', { depth: 2, descriptions: true });
    expect(listing).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ ref: home, role: expect.any(String), children: 2, depth: 1 }),
        expect.objectContaining({ ref: a.id, depth: 1, children: 1 }),
        expect.objectContaining({ name: 'A/child', depth: 2 }),
      ]),
    });
    expect(await view()).toMatchObject({ page: { id: a.id }, ancestors: [], related: [] });
    await kb.removeRoute({ id: edge.id, principals });
    expect(await view()).toMatchObject({ page: { id: a.id }, ancestors: [], related: [] });
    expect(JSON.stringify(await call('knowledge_list', {}))).not.toContain(a.id);
  });
  it('keeps legacy and explicitly published home scopes in explorer breadcrumbs', async () => {
    const { kb, principals, start, a, publish } = await fixture();
    const store = await kb.getStorage();
    const check = async (page: typeof a) => {
      const view = await readKnowledgePage(store, { pageId: page.id, read: await kb.readScopeFor(principals) });
      expect(view).toMatchObject({
        page: { parentId: page.scopeId },
        ancestors: [{ id: page.scopeId, parentId: null }],
      });
    };
    await check(start);
    await publish(start.id, a.scopeId);
    await check(a);
  });
  it('returns only stable refs and no unpublished parent for a nested route or exact ID', async () => {
    const { kb, principals, start, child, call, publish } = await fixture();
    const store = await kb.getStorage();
    const edge = await publish(start.id, child.id);
    const check = async () => {
      const view = await readKnowledgePage(store, { pageId: child.id, read: await kb.readScopeFor(principals) });
      expect(view).toMatchObject({ page: { id: child.id, parentId: null }, ancestors: [], related: [] });
      const result = await call('knowledge_read', { page: child.id });
      expect(result).toMatchObject({ page: { ref: child.id } });
      expect(JSON.stringify(result)).not.toContain('docs:lab');
    };
    await check();
    await kb.removeRoute({ id: edge.id, principals });
    await check();
  });
  it('deduplicates cycles, follows visible descendants and preserves independent paths across restart', async () => {
    const { kb, open, principals, a, b, child, start, alt, call, list, publish } = await fixture();
    await publish(child.id, b.id);
    await publish(b.id, a.id);
    await publish(a.id, start.id);
    expect(await list()).not.toContain(a.id);
    const one = await publish(start.id, a.id);
    const two = await publish(alt.id, a.id);
    expect((await list(open())).split(a.id)).toHaveLength(2);
    expect(await list()).toContain(b.id);
    await kb.removeRoute({ principals, id: one.id });
    expect(await list()).toContain(a.id);
    await kb.removeRoute({ principals, id: two.id });
    expect(await list()).not.toContain(b.id);
    await expect(call('knowledge_read', { page: a.id })).resolves.toMatchObject({ page: { body: 'A' } });
  });
  it('checks both publisher roles and rechecks the viewer grant independently of unlinking', async () => {
    const { kb, home, target, a, start, call, list, publish } = await fixture();
    await expect(kb.publishRoute({ sourceId: start.id, targetId: a.id, principals: [home] })).rejects.toThrow();
    const edge = await publish(start.id, a.id);
    await expect(kb.removeRoute({ id: edge.id, principals: [target] })).rejects.toThrow();
    expect(await list(kb, [target])).not.toContain(a.id);
    expect(await list(kb, [home])).not.toContain(a.id);
    await expect(call('knowledge_read', { page: a.id }, kb, [home])).rejects.toThrow(/not found/);
    expect(await list()).toContain(a.id);
  });
});
