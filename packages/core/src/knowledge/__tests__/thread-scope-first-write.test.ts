import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { buildKnowledgePageTools } from '../page-tools';
import { KnowledgeRun } from '../run';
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

  it('rejects an unknown create value in config, and create on a concrete address', () => {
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

  describe('an existing thread scope', () => {
    const toolsFor = (config: KnowledgeScopeDeclarations, warn: (m: string) => void = () => {}) =>
      buildKnowledgePageTools(
        { runtime: new KnowledgeScopeRuntime(config, async () => store, warn), getStorage: async () => store },
        { read: true, write: true, pins: true },
      );
    const as = async (t: typeof tools, principals: string[], tool: string, input: Record<string, unknown>) =>
      (await t[tool]!.execute!(input as never, agentRunContext('a', principals) as never)) as Record<string, any>;

    it('is late-linked under the resource by a later write run that holds both (#29775)', async () => {
      await as(toolsFor(scopes), ['thread:t-1'], 'knowledge_page', { op: 'write', scope: 'thread:t-1', name: 'Plan' });
      expect((await thread())?.parentId ?? null).toBeNull();

      await as(toolsFor(scopes), ['resource:u-1', 'thread:t-1'], 'knowledge_page', {
        op: 'write',
        scope: 'resource:u-1',
        name: 'Prefs',
      });

      const [resource] = await store.getScopesByAddress(['resource:u-1']);
      expect((await thread())?.parentId).toBe(resource!.id);
    });

    it('is topped up at write start when its declaration gains children and pages', async () => {
      await call('knowledge_page', { op: 'write', scope: 'thread:t-1', name: 'Plan' });
      const grown = {
        ...scopes,
        'thread:$threadId': {
          ...scopes['thread:$threadId']!,
          children: [{ name: 'scratch' }],
          pages: [{ key: 'goals', name: 'Goals' }],
        },
      };

      await as(toolsFor(grown), held, 'knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });

      const scope = await thread();
      expect(await store.getScopesByAddress(['thread:t-1/scratch'])).toHaveLength(1);
      expect(await store.getPageByPath({ scopeId: scope!.id, path: ['goals'], read: 'all' })).toMatchObject({
        name: 'Goals',
      });
    });
  });

  it('a store-served create value it does not know degrades to created at start, with one warning', async () => {
    const served = JSON.parse(JSON.stringify(scopes)) as KnowledgeScopeDeclarations;
    served['thread:$threadId'] = { ...served['thread:$threadId']!, create: 'on-first-read' as never };
    store.getScopeDeclarations = async () => served;
    const warnings: string[] = [];
    const runtime = new KnowledgeScopeRuntime(
      {},
      async () => store,
      m => warnings.push(m),
    );
    tools = buildKnowledgePageTools(
      { runtime, getStorage: async () => store },
      { read: true, write: true, pins: false },
    );

    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Rota' });

    expect(await thread()).toBeDefined();
    expect(warnings).toEqual([
      expect.stringMatching(/ignored the store's create value "on-first-read" on "thread:\$threadId"/),
    ]);
  });

  it('a held custom scope placed under the thread creates the thread with it at write start', async () => {
    const withTask = {
      ...scopes,
      'task:$threadId': { access: [{ principal: 'self', role: 'editor' }], belongsTo: 'thread:$threadId' },
    } satisfies KnowledgeScopeDeclarations;
    const runtime = new KnowledgeScopeRuntime(
      withTask,
      async () => store,
      () => {},
    );
    tools = buildKnowledgePageTools(
      { runtime, getStorage: async () => store },
      { read: true, write: true, pins: false },
    );
    const principals = [...held, 'task:t-1'];

    await tools.knowledge_page!.execute!(
      { op: 'write', scope: 'org:acme', name: 'Holidays' } as never,
      agentRunContext('a', principals) as never,
    );

    const [task] = await store.getScopesByAddress(['task:t-1']);
    expect(task?.parentId).toBe((await thread())?.id);
  });

  describe('pins', () => {
    beforeEach(() => {
      const runtime = new KnowledgeScopeRuntime(
        scopes,
        async () => store,
        () => {},
      );
      tools = buildKnowledgePageTools(
        { runtime, getStorage: async () => store },
        { read: true, write: true, pins: true },
      );
    });

    it('a pin aimed at the thread audience does not create the thread', async () => {
      const { page } = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Tone' });

      await call('knowledge_pin', { op: 'pin', page: page.id, audience: ['thread:t-1'] });

      expect(await thread()).toBeUndefined();
    });

    it('pinning the thread scope page creates the thread when the pin lands', async () => {
      await call('knowledge_pin', { op: 'pin', page: 'thread:t-1', audience: ['thread:t-1'] });

      expect(await thread()).toBeDefined();
    });
  });

  it('a malformed store-served entry is skipped with a warning and the thread run still writes', async () => {
    store.getScopeDeclarations = async () =>
      ({ ...JSON.parse(JSON.stringify(scopes)), 'x:$id': null }) as unknown as KnowledgeScopeDeclarations;
    const warnings: string[] = [];
    const runtime = new KnowledgeScopeRuntime(
      {},
      async () => store,
      m => warnings.push(m),
    );
    tools = buildKnowledgePageTools(
      { runtime, getStorage: async () => store },
      { read: true, write: true, pins: false },
    );

    await call('knowledge_page', { op: 'write', scope: 'thread:t-1', name: 'Plan' });

    expect(await thread()).toBeDefined();
    expect(warnings).toEqual([expect.stringMatching(/skipped the store's scope declaration "x:\$id"/)]);
  });

  it('a held child of the thread creates the thread with it at write start', async () => {
    const withChild = {
      ...scopes,
      'thread:$threadId': { ...scopes['thread:$threadId']!, children: [{ name: 'scratch' }] },
    } satisfies KnowledgeScopeDeclarations;
    const runtime = new KnowledgeScopeRuntime(
      withChild,
      async () => store,
      () => {},
    );

    await KnowledgeRun.start(runtime, store, undefined, {
      write: true,
      principals: [...held, 'thread:t-1/scratch'],
    });

    const [child] = await store.getScopesByAddress(['thread:t-1/scratch']);
    expect(child?.parentId).toBe((await thread())?.id);
  });

  describe('a custom on-write scope defers only when deferring matches creating at start', () => {
    const base = {
      'org:$orgId': { access: [{ principal: 'self', role: 'editor' }] },
    } satisfies KnowledgeScopeDeclarations;
    const withProj = (proj: KnowledgeScopeDeclarations[string]) => ({ ...base, 'proj:$projId': proj });
    const as = (config: KnowledgeScopeDeclarations, principals: string[], input: Record<string, unknown>) => {
      const runtime = new KnowledgeScopeRuntime(
        config,
        async () => store,
        () => {},
      );
      const t = buildKnowledgePageTools(
        { runtime, getStorage: async () => store },
        { read: true, write: true, pins: false },
      );
      return t.knowledge_page!.execute!(input as never, agentRunContext('a', principals) as never) as Promise<any>;
    };
    const proj = async () => (await store.getScopesByAddress(['proj:p1']))[0];

    it('with template pages: an edit by a name both a template and a stored page have is ambiguous, as when created at start', async () => {
      const templated = withProj({
        access: [{ principal: 'self', role: 'owner' }],
        pages: [{ key: 'readme', name: 'Readme' }],
        create: 'on-write',
      });
      await as(templated, ['org:acme'], { op: 'write', scope: 'org:acme', name: 'Readme' });

      await expect(
        as(templated, ['org:acme', 'proj:p1'], { op: 'write', page: 'Readme', body: 'Edited' }),
      ).rejects.toThrow(/more than one|ambiguous/i);
      expect(await proj()).toBeDefined();
    });

    it('with write only through a parent grant: the first edit succeeds, as when created at start', async () => {
      const viaParent = withProj({
        belongsTo: 'org:$orgId',
        access: [
          { principal: 'self', role: 'viewer' },
          { principal: 'org:$orgId', role: 'editor' },
        ],
        create: 'on-write',
      });

      await as(viaParent, ['org:acme', 'proj:p1'], { op: 'write', scope: 'proj:p1', name: 'Plan' });

      expect(await proj()).toBeDefined();
    });

    it('a caller holding only the parent still cannot create a missing scope under it', async () => {
      const viaParent = withProj({
        belongsTo: 'org:$orgId',
        access: [
          { principal: 'self', role: 'viewer' },
          { principal: 'org:$orgId', role: 'editor' },
        ],
        create: 'on-write',
      });

      await expect(as(viaParent, ['org:acme'], { op: 'write', scope: 'proj:p1', name: 'Plan' })).rejects.toThrow();
      expect(await proj()).toBeUndefined();
    });

    it('with children: the children exist after a write elsewhere, as when created at start', async () => {
      const withChildren = withProj({
        access: [{ principal: 'self', role: 'owner' }],
        children: [{ name: 'notes' }],
        create: 'on-write',
      });

      await as(withChildren, ['org:acme', 'proj:p1'], { op: 'write', scope: 'org:acme', name: 'Holidays' });

      expect(await store.getScopesByAddress(['proj:p1/notes'])).toHaveLength(1);
    });

    it('a self owner without templates still defers', async () => {
      const lazy = withProj({ access: [{ principal: 'self', role: 'owner' }], create: 'on-write' });

      await as(lazy, ['org:acme', 'proj:p1'], { op: 'write', scope: 'org:acme', name: 'Holidays' });

      expect(await proj()).toBeUndefined();
    });
  });

  describe("the thread's address never resolves to a page with that name", () => {
    let decoy: Record<string, any>;
    beforeEach(async () => {
      ({ page: decoy } = await call('knowledge_page', {
        op: 'write',
        scope: 'resource:u-1',
        name: 'thread:t-1',
        body: 'decoy',
      }));
      expect(await thread()).toBeUndefined();
    });
    const decoyBody = async () => (await store.getPage({ id: decoy.id, read: 'all' }))?.body;

    it('delete is refused as a scope page, and the named page survives', async () => {
      await expect(call('knowledge_page', { op: 'delete', page: 'thread:t-1' })).rejects.toThrow(
        '"thread:t-1" is a scope page; scope pages can\'t be moved, merged or deleted.',
      );
      expect(await decoyBody()).toBe('decoy');
    });

    it('move is refused as a scope page, and the named page stays put', async () => {
      const home = (await store.getPage({ id: decoy.id, read: 'all' }))?.scopeId;
      await expect(call('knowledge_page', { op: 'move', page: 'thread:t-1', scope: 'org:acme' })).rejects.toThrow(
        /is a scope page/,
      );
      expect((await store.getPage({ id: decoy.id, read: 'all' }))?.scopeId).toBe(home);
    });

    it('merge is refused as a scope page', async () => {
      const { page: other } = await call('knowledge_page', { op: 'write', scope: 'resource:u-1', name: 'Other' });
      await expect(call('knowledge_page', { op: 'merge', page: 'thread:t-1', into: other.id })).rejects.toThrow(
        /is a scope page/,
      );
      expect(await decoyBody()).toBe('decoy');
    });

    it('an edit by address writes the thread scope page, not the named page', async () => {
      await call('knowledge_page', { op: 'write', page: 'thread:t-1', body: 'Working notes' });

      expect((await thread())?.body).toBe('Working notes');
      expect(await decoyBody()).toBe('decoy');
    });

    it('a body link to the address points at the named page until the thread exists, then at the thread', async () => {
      // Body links are a store-wide index, not resolved per run: the thread's creation re-points them.
      const { page: hub } = await call('knowledge_page', {
        op: 'write',
        scope: 'resource:u-1',
        name: 'Hub',
        body: 'See [[thread:t-1]].',
      });
      expect(await store.listPageBodyLinkSources({ toPageIds: [decoy.id] })).toContain(hub.id);

      await call('knowledge_page', { op: 'write', page: 'thread:t-1', body: 'Working notes' });
      const scope = await thread();
      expect(await store.listPageBodyLinkSources({ toPageIds: [scope!.id] })).toContain(hub.id);
      expect(await store.listPageBodyLinkSources({ toPageIds: [decoy.id] })).not.toContain(hub.id);
    });

    it("another thread's address the run doesn't hold still resolves by name, as before", async () => {
      await call('knowledge_page', { op: 'write', scope: 'resource:u-1', name: 'thread:t-2', body: 'other' });
      expect((await call('knowledge_read', { page: 'thread:t-2' })).page?.body).toBe('other');
    });

    it('a read by address is not found rather than the named page, and creates nothing', async () => {
      await expect(call('knowledge_read', { page: 'thread:t-1' })).rejects.toThrow(/not found/);
      expect(await thread()).toBeUndefined();
    });
  });
});
