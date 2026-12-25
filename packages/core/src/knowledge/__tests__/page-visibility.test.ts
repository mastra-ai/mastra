import { describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { agentRunContext } from './agent-run-context';

async function setup() {
  const scope = 'resource:lab';
  const kb = new Knowledge({
    storage: new InMemoryStore(),
    tools: true,
    scopes: { ...knowledgeMemoryScopes(), 'resource:$resourceId': { access: [{ principal: 'self', role: 'editor' }] } },
    propertySchemas: { records: { types: { secret: { label: 'Private', sensitive: true } } } },
  });
  const { page: parent } = await kb.upsertPage({
    scope,
    path: 'private',
    name: 'Private',
    schema: 'records',
    type: 'secret',
  });
  const { page: child } = await kb.upsertPage({ scope, path: 'private/child', name: 'Hidden', body: 'internal' });
  const { page: visible } = await kb.upsertPage({ scope, path: 'other', name: 'Other', body: 'public' });
  const store = await kb.getStorage();
  const tools = kb.createTools();
  const context = agentRunContext('sam', [scope]);
  const call = (name: string, input: object) => tools[name]!.execute!(input as never, context as never);
  const read = (page: string) => call('knowledge_read', { page });
  return { parent, child, visible, store, read, call, scope, kb };
}

describe('same-scope visibility ceiling', () => {
  it('keeps a visible name ahead of a nearby key regardless of hidden namesakes', async () => {
    for (const hidden of [false, true]) {
      const { scope, kb, call, visible, store } = await setup();
      await kb.upsertPage({ scope, path: 'named', name: 'guide' });
      await kb.upsertPage({ scope, path: 'guide', name: 'Alternative' });
      if (hidden) await kb.upsertPage({ scope, path: 'private/duplicate', name: 'guide' });
      const body = '[[guide|Read this]]';
      const result = await call('knowledge_page', { op: 'write', page: visible.id, body });
      expect((await store.getPage({ id: visible.id, read: 'all' }))?.body).toBe(body);
      expect(result).not.toHaveProperty('rewrittenLinks');
    }
  });
  it('rejects unversioned visibility changes before creating destination scopes', async () => {
    const { scope, kb, store } = await setup();
    const toScope = 'resource:new';
    await expect(kb.movePage({ scope, path: 'other', toScope, allowVisibilityChange: true })).rejects.toThrow(
      /expected/,
    );
    expect(await store.getScopesByAddress([toScope])).toHaveLength(0);
  });
  it('treats a hidden branch like missing references, including untyped descendants', async () => {
    const { parent, child, visible, scope, read, store } = await setup();
    for (const ref of [parent.id, child.id, 'Hidden', scope + '#private/child', 'missing'])
      await expect(read(ref)).rejects.toMatchObject({
        message: `Knowledge page "${ref}" not found or not readable. Check the reference and your held scopes and access. Use knowledge_read without a page to list your held scopes and access.`,
      });
    await expect(read(visible.id)).resolves.toMatchObject({ page: { body: 'public' } });
    expect(await store.getPage({ id: child.id, read: 'all' })).toEqual(child);
  });
  it('does not edit a hidden child or create beneath it', async () => {
    const { child, call, scope, store } = await setup();
    for (const args of [
      { page: child.id, body: 'changed' },
      { scope, parent: child.id, name: 'New' },
    ])
      await expect(call('knowledge_page', { op: 'write', ...args })).rejects.toThrow(/not found/);
    expect(await store.getPage({ id: child.id, read: 'all' })).toEqual(child);
    expect(await store.countChildPages({ parentIds: [child.id], read: 'all' })).toEqual({ [child.id]: 0 });
  });
  it('fails closed for broken, deleted, cyclic and cross-scope parent chains', async () => {
    const { visible, read, store } = await setup();
    const home = (await store.getPage({ id: visible.scopeId, read: 'all' }))!;
    const parents = vi.spyOn(store, 'getPageParents');
    for (const rows of [
      [],
      [{ ...home, deletedAt: new Date() }],
      [visible, visible, home],
      [{ ...home, id: 'different' }],
    ]) {
      parents.mockResolvedValue(rows);
      await expect(read(visible.id)).rejects.toThrow(/not found/);
    }
    parents.mockResolvedValue([{ ...home, parentId: 'outside' }]);
    await expect(read(visible.id)).resolves.toMatchObject({ page: { body: 'public' } });
  });
  it('reports ambiguity between visible matches even after four hidden candidates', async () => {
    const { scope, kb, read, call, store, visible } = await setup();
    const { page: second } = await kb.upsertPage({ scope, path: 'second', name: 'Other' });
    for (let i = 0; i < 4; i++) await kb.upsertPage({ scope, path: `private/match${i}`, name: 'Other' });
    await expect(read('Other')).rejects.toThrow(/ambiguous/);
    await expect(call('knowledge_page', { op: 'write', page: 'Other', body: 'changed' })).rejects.toThrow(/ambiguous/);
    for (const row of [second, visible]) expect(await store.getPage({ id: row.id, read: 'all' })).toEqual(row);
  });
  it('guards outstanding explorer scopes and retains an authorized pin', async () => {
    const scope = 'resource:lab';
    const kb = new Knowledge({
      storage: new InMemoryStore(),
      scopes: knowledgeMemoryScopes(),
      tools: true,
      pinnedContext: { maxPins: 2 },
      propertySchemas: { records: { types: { sealed: { label: 'Sealed' } } } },
    });
    const { page } = await kb.upsertPage({ scope, path: 'open', name: 'Open', body: 'visible' });
    const store = await kb.getStorage();
    await store.addPinAudience({ pageId: page.id, audience: [scope], createdBy: 'host' });
    const read = await kb.readScopeFor([scope]);
    expect(await kb.getPinnedContext({ principals: [scope] })).toHaveLength(1);
    await kb.upsertPage({ scope, path: 'record', name: 'Record', schema: 'records', type: 'sealed' });
    // A previously issued plain projection can still read Open, not the new typed page.
    expect((await store.listPages({ read })).pages.map(p => p.name)).toEqual(['Open']);
    const fresh = await kb.readScopeFor([scope]);
    expect((await store.listPages({ read: fresh })).pages.map(p => p.name)).toEqual(['Open', 'Record']);
    expect(await kb.getPinnedContext({ principals: [scope] })).toHaveLength(1);
  });
  it('filters secondary projections without refusing visible siblings', async () => {
    const { scope, call, kb, read } = await setup();
    // Projection parity replaces the temporary whole-tree refusal.
    expect(await call('knowledge_search', { query: 'Hidden' })).toMatchObject({ results: [] });
    expect(await call('knowledge_list', {})).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ ref: scope, children: 1 })]),
    });
    const output = JSON.stringify(await read(scope));
    expect(output).toContain('Other');
    expect(output).not.toMatch(/Private|Hidden/);
    expect(await kb.getPinnedContext({ principals: [scope] })).toEqual([]);
  });
});

it('suggests the same visible guide for missing and unpublished scope paths', async () => {
  const self = { access: [{ principal: 'self', role: 'owner' as const }] };
  const kb = new Knowledge({
    storage: new InMemoryStore(),
    tools: true,
    scopes: { 'home:$id': self, 'docs:$id': { ...self, discovery: 'routes' } },
  });
  await kb.upsertPage({ scope: 'home:local', path: 'guide', name: 'Public guide' });
  const message = async () => {
    const tools = kb.createTools({ principals: ['home:local', 'docs:lab'] });
    try {
      await tools.knowledge_read!.execute!({ page: 'docs:lab#guide' }, {});
    } catch (error) {
      if (error instanceof Error) return error.message;
      throw error;
    }
    throw Error('Expected a missing page');
  };
  const missing = await message();
  expect(missing).toContain('Public guide');
  await kb.upsertPage({ scope: 'docs:lab', path: 'guide', name: 'Private guide' });
  expect(await message()).toBe(missing);
});
