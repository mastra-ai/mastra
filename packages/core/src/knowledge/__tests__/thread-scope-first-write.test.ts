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

describe('Knowledge Memory thread and resource scopes are created by their first write', () => {
  let store: KnowledgeStorage;
  let tools: ReturnType<typeof buildKnowledgePageTools>;

  const call = async (tool: string, input: Record<string, unknown>) =>
    (await tools[tool]!.execute!(input as never, agentRunContext('a', held) as never)) as Record<string, any>;
  const thread = async () => (await store.getScopesByAddress(['thread:t-1']))[0];
  const resource = async () => (await store.getScopesByAddress(['resource:u-1']))[0];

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

  it('a write to another scope leaves no thread or resource scope, and still creates every other held scope at start', async () => {
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });

    expect(await thread()).toBeUndefined();
    expect(await resource()).toBeUndefined();
    // #31308: a held scope with no page yet lists with its first-write role and `empty`.
    const before = (await call('knowledge_read', {})).scopes.find((s: any) => s.address === 'thread:t-1');
    expect(before).toMatchObject({ role: 'owner', can: 'write', empty: true });
    const listed = (await call('knowledge_read', {})).scopes.find((s: any) => s.address === 'resource:u-1');
    expect(listed).toMatchObject({ role: 'owner', can: 'write', empty: true });
    // The tenant (self editor) and a scope with children and pages are still created at start.
    const created = await store.getScopesByAddress(['org:acme', 'resource:u-1', 'team:eng', 'team:eng/internal']);
    expect(created.map(scope => scope.address).sort()).toEqual(['org:acme', 'team:eng', 'team:eng/internal']);
    const [team] = await store.getScopesByAddress(['team:eng']);
    expect(await store.getPageByPath({ scopeId: team!.id, path: ['readme'], read: 'all' })).toMatchObject({
      name: 'Readme',
    });
  });

  it('the tenant, where self is only editor, is created at start by a write elsewhere', async () => {
    await call('knowledge_page', { op: 'write', scope: 'team:eng', name: 'Rota' });

    expect(await store.getScopesByAddress(['org:acme'])).toHaveLength(1);
    expect(await resource()).toBeUndefined();
  });

  it('a page created in the resource scope creates it, placed under the tenant, and leaves the thread', async () => {
    const result = await call('knowledge_page', { op: 'write', scope: 'resource:u-1', name: 'Prefs' });

    const [org] = await store.getScopesByAddress(['org:acme']);
    expect((await resource())?.parentId).toBe(org!.id);
    expect((await store.getPage({ id: result.page.id, read: 'all' }))?.scopeId).toBe((await resource())!.id);
    expect(await thread()).toBeUndefined();
  });

  it('a page created in the thread scope creates the resource, then the thread under it, and the page lands there', async () => {
    const result = await call('knowledge_page', { op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });

    const scope = await thread();
    const [org] = await store.getScopesByAddress(['org:acme']);
    expect((await resource())?.parentId).toBe(org!.id);
    expect(scope?.parentId).toBe((await resource())!.id);
    const page = await store.getPageByPath({ scopeId: scope!.id, path: ['plan'], read: 'all' });
    expect(page?.id).toBe(result.page.id);
    expect((await call('knowledge_read', { page: 'thread:t-1#plan' })).page.name).toBe('Plan');
    const after = (await call('knowledge_read', {})).scopes.find((s: any) => s.address === 'thread:t-1');
    expect(after).toMatchObject({ role: 'owner', can: 'write' });
    expect(after.empty).toBeUndefined();
  });

  it('a path create into the thread creates the resource, the thread under it, the parents and the page, in one write', async () => {
    const result = await call('knowledge_page', {
      op: 'write',
      scope: 'thread:t-1',
      name: 'Trips/2027/Japan',
      sequence: { orderBy: 'timeline' },
    });

    const scope = await thread();
    expect(scope?.parentId).toBe((await resource())!.id);
    const trips = await store.getPageByPath({ scopeId: scope!.id, path: ['Trips'], read: 'all' });
    const page = await store.getPageByPath({ scopeId: scope!.id, path: ['Trips', '2027', 'Japan'], read: 'all' });
    expect(trips?.parentId).toBe(scope!.id);
    expect(page?.id).toBe(result.page.id);
    expect(await store.sequences!.getSequence({ pageId: page!.id })).toMatchObject({ orderBy: 'timeline' });
  });

  it('an edit of the uncreated thread naming another scope is refused and creates no thread; naming its own creates it', async () => {
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });
    for (const scope of ['org:acme', 'resource:u-1', 'nonsense']) {
      await expect(call('knowledge_page', { op: 'write', page: 'thread:t-1', scope, body: 'x' })).rejects.toThrow(
        '"thread:t-1" lives in scope "thread:t-1"; editing it takes that scope or none. Use op "move"',
      );
    }
    expect(await thread()).toBeUndefined();
    expect(await resource()).toBeUndefined();

    await call('knowledge_page', { op: 'write', page: 'thread:t-1', scope: 'thread:t-1', body: 'Notes' });
    expect((await thread())?.body).toBe('Notes');
  });

  it('an edit of a nested scope page takes its actual parent; a refused first edit creates no thread (#33688)', async () => {
    await expect(
      call('knowledge_page', { op: 'write', page: 'thread:t-1', parent: 'org:acme', body: 'x' }),
    ).rejects.toThrow('Editing a page takes only its current parent and key, or neither');
    expect(await thread()).toBeUndefined();
    expect(await resource()).toBeUndefined();

    await call('knowledge_page', { op: 'write', page: 'thread:t-1', body: 'Notes' });
    await call('knowledge_page', { op: 'write', page: 'thread:t-1', parent: 'resource:u-1', body: 'More' });
    expect((await thread())?.body).toBe('More');
    await expect(
      call('knowledge_page', { op: 'write', page: 'thread:t-1', parent: 'org:acme', body: 'x' }),
    ).rejects.toThrow('Editing a page takes only its current parent and key, or neither');
  });

  it('an edit of the uncreated thread by a name variant takes its own scope and creates it; another scope is refused first', async () => {
    await expect(
      call('knowledge_page', { op: 'write', page: 'Thread:t-1', scope: 'org:acme', body: 'x' }),
    ).rejects.toThrow('"Thread:t-1" lives in scope "thread:t-1"; editing it takes that scope or none.');
    expect(await thread()).toBeUndefined();

    await call('knowledge_page', { op: 'write', page: 'Thread:t-1', scope: 'thread:t-1', body: 'Variant' });
    expect((await thread())?.body).toBe('Variant');
  });

  it('an edit whose reference is ambiguous is refused without creating the held thread', async () => {
    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Thread:t-1' });
    await expect(
      call('knowledge_page', { op: 'write', page: 'Thread:t-1', scope: 'thread:t-1', body: 'x' }),
    ).rejects.toThrow('Knowledge page name "Thread:t-1" is ambiguous');
    expect(await thread()).toBeUndefined();
    expect(await resource()).toBeUndefined();
  });

  it('a path create into the thread that is refused before writing creates no thread or resource', async () => {
    await expect(
      call('knowledge_page', { op: 'write', scope: 'thread:t-1', name: `Trips/${'x'.repeat(300)}` }),
    ).rejects.toThrow(/at most 255 characters/);

    expect(await thread()).toBeUndefined();
    expect(await resource()).toBeUndefined();
  });

  it('a path create into the thread below a parent in another scope is refused, and places no page', async () => {
    const { page: holidays } = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });

    await expect(
      call('knowledge_page', { op: 'write', scope: 'thread:t-1', parent: holidays.ref, name: 'A/B' }),
    ).rejects.toThrow(`Parent "${holidays.ref}" is not in scope "thread:t-1".`);

    const { pages } = await store.listPages({ read: 'all', limit: 50 });
    expect(pages.filter(page => page.name === 'A' || page.name === 'B')).toEqual([]);
  });

  it('a path create into the thread whose page write fails rolls the new thread and resource back with it', async () => {
    const createPage = store.createPage.bind(store);
    store.createPage = async input => {
      if (input.name === 'Japan') throw new Error('store refused the page');
      return createPage(input);
    };

    await expect(call('knowledge_page', { op: 'write', scope: 'thread:t-1', name: 'Trips/Japan' })).rejects.toThrow(
      'store refused the page',
    );

    expect(await thread()).toBeUndefined();
    expect(await resource()).toBeUndefined();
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

  it('searching the thread scope before it exists finds no sequence item from another scope, and creates nothing', async () => {
    const { page } = await call('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Support log',
      sequence: { orderBy: 'timeline' },
    });
    await call('knowledge_sequence', { op: 'append', in: page.ref, body: 'Reimbursement approved for parcel' });
    const items = (result: Record<string, any>) => result.results.filter((hit: any) => hit.type === 'item');
    expect(items(await call('knowledge_search', { query: 'reimbursement parcel' }))).toHaveLength(1);

    const scoped = await call('knowledge_search', { query: 'reimbursement parcel', scope: ['thread:t-1'] });

    expect(scoped.results).toEqual([]);
    expect(await thread()).toBeUndefined();
    expect(await resource()).toBeUndefined();
  });

  it('a thread or resource declaration with a field off the allow-list is created at write start, as before', async () => {
    const runtime = new KnowledgeScopeRuntime(
      {
        ...scopes,
        'thread:$threadId': { ...scopes['thread:$threadId']!, displayLabel: 'Thread' },
        'resource:$resourceId': { ...scopes['resource:$resourceId']!, description: 'You' },
      },
      async () => store,
      () => {},
    );
    tools = buildKnowledgePageTools(
      { runtime, getStorage: async () => store },
      { read: true, write: true, pins: false },
    );

    await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });

    expect(await thread()).toBeDefined();
    expect(await resource()).toBeDefined();
  });

  it('defers through declarations the store serves as JSON (Platform: config scopes are empty)', async () => {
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
    expect(await resource()).toBeUndefined();
    const created = await store.getScopesByAddress(['org:acme', 'resource:u-1', 'team:eng', 'team:eng/internal']);
    expect(created).toHaveLength(3);

    await call('knowledge_page', { op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });
    expect((await thread())?.parentId).toBe((await resource())!.id);
  });

  it('a stray create key from an unreleased build is an unknown field: the thread is created at start, as on main', async () => {
    const served = JSON.parse(JSON.stringify(scopes)) as KnowledgeScopeDeclarations;
    served['thread:$threadId'] = { ...served['thread:$threadId']!, create: 'on-write' } as never;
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

    // As on main: the thread is created at start, and its resource with it as its parent.
    expect((await thread())?.parentId).toBe((await resource())!.id);
    expect(warnings).toEqual([]);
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

  describe('a custom scope defers only when deferring matches creating at start', () => {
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
      });

      await expect(as(viaParent, ['org:acme'], { op: 'write', scope: 'proj:p1', name: 'Plan' })).rejects.toThrow();
      expect(await proj()).toBeUndefined();
    });

    it('with children: the children exist after a write elsewhere, as when created at start', async () => {
      const withChildren = withProj({
        access: [{ principal: 'self', role: 'owner' }],
        children: [{ name: 'notes' }],
      });

      await as(withChildren, ['org:acme', 'proj:p1'], { op: 'write', scope: 'org:acme', name: 'Holidays' });

      expect(await store.getScopesByAddress(['proj:p1/notes'])).toHaveLength(1);
    });

    it('a self owner without templates still defers', async () => {
      const lazy = withProj({ access: [{ principal: 'self', role: 'owner' }] });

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

  describe('the deferred resource scope', () => {
    const as = async (principals: string[], tool: string, input: Record<string, unknown>) =>
      (await buildKnowledgePageTools(
        {
          runtime: new KnowledgeScopeRuntime(
            scopes,
            async () => store,
            () => {},
          ),
          getStorage: async () => store,
        },
        { read: true, write: true, pins: false },
      )[tool]!.execute!(input as never, agentRunContext('a', principals) as never)) as Record<string, any>;

    it('a first write from a run without the tenant leaves it unlinked until a run holds both (#29775)', async () => {
      await as(['resource:u-1'], 'knowledge_page', { op: 'write', scope: 'resource:u-1', name: 'Prefs' });
      expect((await resource())?.parentId ?? null).toBeNull();

      await as(['org:acme', 'resource:u-1'], 'knowledge_page', { op: 'write', scope: 'org:acme', name: 'Holidays' });

      const [org] = await store.getScopesByAddress(['org:acme']);
      expect((await resource())?.parentId).toBe(org!.id);
    });

    describe('its address never resolves to a page with that name', () => {
      let decoy: Record<string, any>;
      beforeEach(async () => {
        ({ page: decoy } = await call('knowledge_page', {
          op: 'write',
          scope: 'org:acme',
          name: 'resource:u-1',
          body: 'decoy',
        }));
        expect(await resource()).toBeUndefined();
      });
      const decoyPage = async () => store.getPage({ id: decoy.id, read: 'all' });

      it('delete is refused as a scope page, creating nothing', async () => {
        await expect(call('knowledge_page', { op: 'delete', page: 'resource:u-1' })).rejects.toThrow(/is a scope page/);
        expect((await decoyPage())?.body).toBe('decoy');
        expect(await resource()).toBeUndefined();
      });

      it('move is refused as a scope page, creating nothing', async () => {
        const home = (await decoyPage())?.scopeId;
        await expect(call('knowledge_page', { op: 'move', page: 'resource:u-1', scope: 'team:eng' })).rejects.toThrow(
          /is a scope page/,
        );
        expect((await decoyPage())?.scopeId).toBe(home);
        expect(await resource()).toBeUndefined();
      });

      it('merge is refused as a scope page, creating nothing', async () => {
        const { page: other } = await call('knowledge_page', { op: 'write', scope: 'org:acme', name: 'Other' });
        await expect(call('knowledge_page', { op: 'merge', page: 'resource:u-1', into: other.id })).rejects.toThrow(
          /is a scope page/,
        );
        expect((await decoyPage())?.body).toBe('decoy');
        expect(await resource()).toBeUndefined();
      });
    });
  });
});
