import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { buildKnowledgePageTools } from '../page-tools';
import { knowledgeDeliveredPins } from '../pinned';
import { KnowledgeRun } from '../run';
import { KnowledgeScopeRuntime } from '../scope-runtime';
import { agentRunContext } from './agent-run-context';

type Declaration = KnowledgeScopeDeclarations[string];
const org = { 'org:$orgId': { access: [{ principal: 'self', role: 'editor' }] } } satisfies KnowledgeScopeDeclarations;
const owner = [{ principal: 'self', role: 'owner' }] satisfies Declaration['access'];
const held = ['org:acme', 'proj:p1'];

async function world(config: KnowledgeScopeDeclarations) {
  const store = (await new InMemoryStore().getStore('knowledge'))!;
  await store.init();
  const runtime = new KnowledgeScopeRuntime(
    config,
    async () => store,
    () => {},
  );
  const tools = buildKnowledgePageTools(
    { runtime, getStorage: async () => store },
    { read: true, write: true, pins: false },
  );
  const call = async (tool: string, principals: string[], input: Record<string, unknown>) =>
    (await tools[tool]!.execute!(input as never, agentRunContext('a', principals) as never)) as Record<string, any>;
  return { store, runtime, call };
}
type World = Awaited<ReturnType<typeof world>>;

/** Runs a scenario with `proj:$projId` created at start (main) and with `create: 'on-write'`. */
async function both(proj: Declaration, extra: KnowledgeScopeDeclarations, scenario: (w: World) => Promise<unknown>) {
  const eager = await scenario(await world({ ...org, 'proj:$projId': proj, ...extra }));
  const lazy = await scenario(await world({ ...org, 'proj:$projId': { ...proj, create: 'on-write' }, ...extra }));
  return { eager, lazy };
}

const projListing = async ({ call }: World) => {
  await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays' });
  const { scopes } = await call('knowledge_read', held, {});
  const { address, description, empty } = scopes.find((scope: any) => scope.address === 'proj:p1');
  return { address, description, empty };
};

const projPins = async ({ call, store, runtime }: World) => {
  await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays' });
  const run = await KnowledgeRun.start(runtime, store, undefined, { write: true, principals: held });
  return (await knowledgeDeliveredPins(run, { maxPins: 20, maxTokens: 500 }, true)).map(pin => pin.text);
};

describe("create: 'on-write' reads the same as creating at start", () => {
  it('lists a declared description before the first write', async () => {
    const { eager, lazy } = await both({ access: owner, description: 'Project space' }, {}, projListing);
    expect(eager).toMatchObject({ description: 'Project space' });
    expect(lazy).toEqual(eager);
  });

  it("lists a concrete address's description before the first write", async () => {
    const { eager, lazy } = await both({ access: owner }, { 'proj:p1': { description: 'P1' } }, projListing);
    expect(eager).toMatchObject({ description: 'P1' });
    expect(lazy).toEqual(eager);
  });

  it('delivers a declared pinnedContext listing before the first write', async () => {
    const { eager, lazy } = await both(
      { access: owner, pinnedContext: [{ list: 'proj:$projId', depth: 1 }] } as Declaration,
      {},
      projPins,
    );
    expect(eager).toHaveLength(1);
    expect(lazy).toEqual(eager);
  });

  it("delivers a concrete address's pinnedContext before the first write", async () => {
    const { eager, lazy } = await both(
      { access: owner },
      { 'proj:p1': { pinnedContext: [{ list: 'proj:p1', depth: 1 }] } as Declaration },
      projPins,
    );
    expect(eager).toHaveLength(1);
    expect(lazy).toEqual(eager);
  });

  it('a scope declared with only the allowed fields defers', async () => {
    const { store, call } = await world({
      ...org,
      'proj:$projId': { access: owner, belongsTo: 'org:$orgId', pinnedContextPriority: 3, create: 'on-write' },
      'proj:p1': { access: [{ principal: 'org:acme', role: 'viewer' }], pinnedContextPriority: 4 },
    });

    await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays' });

    expect(await store.getScopesByAddress(['proj:p1'])).toEqual([]);
  });

  it('the Memory thread declaration uses only fields that keep it deferring', () => {
    // Adding a field here that isn't allowed would silently turn thread laziness off; fail loudly instead.
    expect(Object.keys(knowledgeMemoryScopes()['thread:$threadId']!).sort()).toEqual([
      'access',
      'belongsTo',
      'create',
      'pinnedContextPriority',
    ]);
  });
});

// Where waiting can't match creating at start without changing link or name resolution. Stated as
// trade-offs; the Memory thread's runs always hold its resource, so (b) doesn't reach it.
describe("create: 'on-write' until the first write (trade-offs)", () => {
  const proj = { access: owner, belongsTo: 'org:$orgId' } satisfies Declaration;

  it('a link to the scope resolves once the first write creates it, not before', async () => {
    const { eager, lazy } = await both(proj, {}, async ({ call, store }) => {
      const { page } = await call('knowledge_page', held, {
        op: 'write',
        scope: 'org:acme',
        name: 'Hub',
        body: 'See [[proj:p1]].',
      });
      const resolved = async () => {
        const [scope] = await store.getScopesByAddress(['proj:p1']);
        return !!scope && (await store.listPageBodyLinkSources({ toPageIds: [scope.id] })).includes(page.id);
      };
      const before = await resolved();
      await call('knowledge_page', held, { op: 'write', scope: 'proj:p1', name: 'Plan' });
      return { before, after: await resolved() };
    });
    expect(eager).toEqual({ before: true, after: true });
    expect(lazy).toEqual({ before: false, after: true });
  });

  it('a first write from a run without the parent leaves the scope unlinked until a run holds both', async () => {
    const { eager, lazy } = await both(proj, {}, async ({ call, store }) => {
      const linked = async () => {
        const [scope] = await store.getScopesByAddress(['proj:p1']);
        const [parent] = await store.getScopesByAddress(['org:acme']);
        return !!scope && scope.parentId === parent?.id;
      };
      await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays' });
      await call('knowledge_page', ['proj:p1'], { op: 'write', scope: 'proj:p1', name: 'Plan' });
      const first = await linked();
      await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Rota' });
      return { first, later: await linked() };
    });
    expect(eager).toEqual({ first: true, later: true });
    expect(lazy).toEqual({ first: false, later: true });
  });

  it("a read of the scope's address is never a page with that name, before or after the scope exists", async () => {
    const { eager, lazy } = await both(proj, {}, async ({ call }) => {
      await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'proj:p1', body: 'decoy' });
      return call('knowledge_read', held, { page: 'proj:p1' }).then(
        result => result.page?.body ?? null,
        (error: Error) => error.constructor.name,
      );
    });
    expect(eager).not.toBe('decoy');
    expect(lazy).toBe('KnowledgeNotFoundError');
  });
});
