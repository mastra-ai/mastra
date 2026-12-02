import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { buildKnowledgePageTools } from '../page-tools';
import { KnowledgeScopeRuntime } from '../scope-runtime';
import { agentRunContext } from './agent-run-context';

const scopes: KnowledgeScopeDeclarations = {
  ...knowledgeMemoryScopes(),
  'team:$teamId': {
    access: [{ principal: 'self', role: 'editor' }],
    children: [{ name: 'internal' }],
    pages: [{ key: 'readme', name: 'Readme' }],
  },
};

const held = ['org:acme', 'team:eng', 'resource:u-1', 'thread:t-1'];

describe('Knowledge Memory thread scope is created by its first write', () => {
  let store: KnowledgeStorage;
  let tools: ReturnType<typeof buildKnowledgePageTools>;

  const call = async (tool: string, input: Record<string, unknown>) =>
    (await tools[tool]!.execute!(input as never, agentRunContext('a', held) as never)) as Record<string, any>;
  const thread = async () => (await store.getScopesByAddress(['thread:t-1']))[0];

  beforeEach(async () => {
    store = (await new InMemoryStore().getStore('knowledge'))!;
    await store.init();
    const runtime = new KnowledgeScopeRuntime(
      scopes,
      async () => store,
      () => {},
    );
    tools = buildKnowledgePageTools(
      { runtime, getStorage: async () => store },
      { read: true, write: true, pins: false },
    );
  });

  it('a write to another scope leaves no thread scope, and still creates every other held scope at start', async () => {
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });

    expect(await thread()).toBeUndefined();
    // #31308: a held scope with no page yet lists with its first-write role and `empty`.
    const before = (await call('knowledge_read', {})).scopes.find((s: any) => s.address === 'thread:t-1');
    expect(before).toMatchObject({ role: 'owner', can: 'write', empty: true });
    const created = await store.getScopesByAddress(['org:acme', 'resource:u-1', 'team:eng', 'team:eng/internal']);
    expect(created.map(scope => scope.address).sort()).toEqual([
      'org:acme',
      'resource:u-1',
      'team:eng',
      'team:eng/internal',
    ]);
    const [team] = await store.getScopesByAddress(['team:eng']);
    expect(await store.getPageByPath({ scopeId: team!.id, path: ['readme'], read: 'all' })).toMatchObject({
      name: 'Readme',
    });
    const [resource] = await store.getScopesByAddress(['resource:u-1']);
    const [org] = await store.getScopesByAddress(['org:acme']);
    expect(resource!.parentId).toBe(org!.id);
  });

  it('a page created in the thread scope creates it, placed under the resource, and the page lands there', async () => {
    const result = await call('knowledge_page', { op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });

    const scope = await thread();
    const [resource] = await store.getScopesByAddress(['resource:u-1']);
    expect(scope?.parentId).toBe(resource!.id);
    const page = await store.getPageByPath({ scopeId: scope!.id, path: ['plan'], read: 'all' });
    expect(page?.id).toBe(result.page.id);
    expect((await call('knowledge_read', { page: 'thread:t-1#plan' })).page.name).toBe('Plan');
    const after = (await call('knowledge_read', {})).scopes.find((s: any) => s.address === 'thread:t-1');
    expect(after).toMatchObject({ role: 'owner', can: 'write' });
    expect(after.empty).toBeUndefined();
  });

  it('writing the thread scope page body creates the scope', async () => {
    await call('knowledge_page', { op: 'write', page: 'thread:t-1', body: 'Working notes' });

    expect((await thread())?.body).toBe('Working notes');
  });

  it('a note stamped on the thread scope creates it', async () => {
    const { page } = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });
    expect(await thread()).toBeUndefined();

    await call('knowledge_note', { op: 'add', page: page.id, text: 'Ask about Easter', scope: ['thread:t-1'] });

    expect(await thread()).toBeDefined();
  });

  it('a read run creates no scope', async () => {
    await expect(call('knowledge_read', { page: 'thread:t-1' })).rejects.toThrow(/not found/);
    expect(await store.getScopesByAddress(['org:acme', 'team:eng', 'resource:u-1', 'thread:t-1'])).toEqual([]);
  });

  it('a thread declaration without create is created at write start, as before', async () => {
    const { create: _create, ...eager } = scopes['thread:$threadId']!;
    const runtime = new KnowledgeScopeRuntime(
      { ...scopes, 'thread:$threadId': eager },
      async () => store,
      () => {},
    );
    tools = buildKnowledgePageTools(
      { runtime, getStorage: async () => store },
      { read: true, write: true, pins: false },
    );

    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });

    expect(await thread()).toBeDefined();
  });

  it('carries create through declarations the store serves as JSON (Platform: config scopes are empty)', async () => {
    const served = JSON.parse(JSON.stringify(scopes)) as KnowledgeScopeDeclarations;
    store.getScopeDeclarations = async () => served;
    const runtime = new KnowledgeScopeRuntime(
      {},
      async () => store,
      () => {},
    );
    tools = buildKnowledgePageTools(
      { runtime, getStorage: async () => store },
      { read: true, write: true, pins: false },
    );

    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });
    expect(await thread()).toBeUndefined();
    const created = await store.getScopesByAddress(['org:acme', 'resource:u-1', 'team:eng', 'team:eng/internal']);
    expect(created).toHaveLength(4);

    await call('knowledge_page', { op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });
    expect(await thread()).toBeDefined();
  });

  it('rejects an unknown create value and create on a concrete address', () => {
    expect(
      () =>
        new KnowledgeScopeRuntime(
          { 'x:$id': { create: 'later' as never } },
          async () => store,
          () => {},
        ),
    ).toThrow(/unknown create value/);
    expect(
      () =>
        new KnowledgeScopeRuntime(
          { 'x:$id': {}, 'x:one': { create: 'on-write' } },
          async () => store,
          () => {},
        ),
    ).toThrow(/declare create on "x:\$id"/);
  });
});
