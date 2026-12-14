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

/**
 * Runs a scenario with `proj:$projId` created at start (main: a `displayLabel` takes it off the deferral
 * allow-list without changing what the model sees) and as declared, deferred when the allow-list lets it.
 */
async function both(proj: Declaration, extra: KnowledgeScopeDeclarations, scenario: (w: World) => Promise<unknown>) {
  const eager = await scenario(await world({ ...org, 'proj:$projId': { ...proj, displayLabel: 'Project' }, ...extra }));
  const lazy = await scenario(await world({ ...org, 'proj:$projId': proj, ...extra }));
  return { eager, lazy };
}

const projListing = async ({ call }: World) => {
  await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays', key: 'holidays' });
  const { scopes } = await call('knowledge_read', held, {});
  const { address, description, empty } = scopes.find((scope: any) => scope.address === 'proj:p1');
  return { address, description, empty };
};

const projPins = async ({ call, store, runtime }: World) => {
  await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays', key: 'holidays' });
  const run = await KnowledgeRun.start(runtime, store, undefined, { write: true, principals: held });
  return (await knowledgeDeliveredPins(run, { maxPins: 20, maxTokens: 500 }, true)).map(pin => pin.text);
};

/** An ambiguity names the same refs as main, maybe in another order (see run.ts). */
const sortRefs = (message: string) =>
  message.replace(/refs: (.*)\.$/, (_, refs: string) => `refs: ${refs.split(', ').sort().join(', ')}.`);

describe('a deferred scope reads the same as creating at start', () => {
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
      'proj:$projId': { access: owner, belongsTo: 'org:$orgId', pinnedContextPriority: 3 },
      'proj:p1': { access: [{ principal: 'org:acme', role: 'viewer' }], pinnedContextPriority: 4 },
    });

    await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays', key: 'holidays' });

    expect(await store.getScopesByAddress(['proj:p1'])).toEqual([]);
  });

  it('the Memory thread declaration uses only fields that keep it deferring', () => {
    // Adding a field here that isn't allowed would silently turn thread laziness off; fail loudly instead.
    expect(Object.keys(knowledgeMemoryScopes()['thread:$threadId']!).sort()).toEqual([
      'access',
      'belongsTo',
      'pinnedContextPriority',
    ]);
  });
});

// Where waiting can't match creating at start without changing link or name resolution. Stated as
// trade-offs; the Memory thread's runs always hold its resource, so (b) doesn't reach it.
describe('a deferred scope until the first write (trade-offs)', () => {
  const proj = { access: owner, belongsTo: 'org:$orgId' } satisfies Declaration;

  it('a link to the scope resolves once the first write creates it, not before', async () => {
    const { eager, lazy } = await both(proj, {}, async ({ call, store }) => {
      const { page } = await call('knowledge_page', held, {
        op: 'write',
        scope: 'org:acme',
        name: 'Hub',
        key: 'hub',
        body: 'See [[proj:p1]].',
      });
      const resolved = async () => {
        const [scope] = await store.getScopesByAddress(['proj:p1']);
        return !!scope && (await store.listPageBodyLinkSources({ toPageIds: [scope.id] })).includes(page.id);
      };
      const before = await resolved();
      await call('knowledge_page', held, { op: 'write', scope: 'proj:p1', name: 'Plan', key: 'plan' });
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
      await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays', key: 'holidays' });
      await call('knowledge_page', ['proj:p1'], { op: 'write', scope: 'proj:p1', name: 'Plan', key: 'plan' });
      const first = await linked();
      await call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Rota', key: 'rota' });
      return { first, later: await linked() };
    });
    expect(eager).toEqual({ first: true, later: true });
    expect(lazy).toEqual({ first: false, later: true });
  });

  it("a read of the scope's address is never a page with that name, before or after the scope exists", async () => {
    const { eager, lazy } = await both(proj, {}, async ({ call }) => {
      await call('knowledge_page', held, {
        op: 'write',
        scope: 'org:acme',
        name: 'proj:p1',
        key: 'proj:p1',
        body: 'decoy',
      });
      return call('knowledge_read', held, { page: 'proj:p1' }).then(
        result => result.page?.body ?? null,
        (error: Error) => error.constructor.name,
      );
    });
    expect(eager).not.toBe('decoy');
    expect(lazy).toBe('KnowledgeNotFoundError');
  });
});

describe('a deferred scope is no more destructive than creating at start', () => {
  const outcome = (promise: Promise<Record<string, any>>) =>
    promise.then(
      () => 'ok',
      (error: Error) => error.message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>'),
    );
  /** A page named like the address, written by a run that doesn't hold `proj:p1`. */
  const decoy = async ({ call }: World) =>
    (
      await call('knowledge_page', ['org:acme'], {
        op: 'write',
        scope: 'org:acme',
        name: 'proj:p1',
        key: 'proj:p1',
        body: 'decoy',
      })
    ).page.id as string;
  const alive = async ({ store }: World, id: string) => {
    const page = await store.getPage({ id, read: 'all' });
    return !!page && !page.deletedAt && page.body === 'decoy';
  };

  it('a read run reads a page named like a scope address that start would not defer, as before', async () => {
    const { eager, lazy } = await both({ access: owner, pages: [{ key: 'readme', name: 'Readme' }] }, {}, async w => {
      await decoy(w);
      return outcome(w.call('knowledge_read', held, { page: 'proj:p1' }).then(r => ({ body: r.page?.body })));
    });
    expect(eager).toBe('ok');
    expect(lazy).toEqual(eager);
  });

  for (const ref of ['Proj:p1', 'proj:P1', ' proj:p1']) {
    for (const op of ['delete', 'move', 'merge'] as const) {
      it(`${op} of "${ref}" leaves a page named like the address alone`, async () => {
        const { eager, lazy } = await both({ access: owner }, {}, async w => {
          const id = await decoy(w);
          const { page: other } = await w.call('knowledge_page', held, {
            op: 'write',
            scope: 'org:acme',
            name: 'O',
            key: 'o',
          });
          const input =
            op === 'delete'
              ? { op, page: ref }
              : op === 'move'
                ? { op, page: ref, scope: 'org:acme', parent: other.id }
                : { op, page: ref, into: other.id };
          return { result: sortRefs(await outcome(w.call('knowledge_page', held, input))), alive: await alive(w, id) };
        });
        expect(eager.alive).toBe(true);
        expect(lazy).toEqual(eager);
      });
    }
  }

  it('a variant of the address with no page by that name means the scope, as before', async () => {
    const { eager, lazy } = await both({ access: owner }, {}, w =>
      outcome(w.call('knowledge_page', held, { op: 'delete', page: 'Proj:p1' })),
    );
    expect(eager).toMatch(/is a scope page/);
    expect(lazy).toEqual(eager);
  });

  it('the variants are refused as ambiguous, naming both pages', async () => {
    const { lazy } = await both({ access: owner }, {}, async w => {
      await decoy(w);
      return outcome(w.call('knowledge_page', held, { op: 'delete', page: 'Proj:p1' }));
    });
    expect(lazy).toMatch(/is ambiguous; use one of these refs: .*proj:p1/);
  });

  it('a read run with a variant of the address creates nothing, as before', async () => {
    const { eager, lazy } = await both({ access: owner }, {}, async w => {
      const result = await outcome(w.call('knowledge_read', held, { page: 'Proj:p1' }).then(() => ({})));
      return { result, scopes: (await w.store.getScopesByAddress(['proj:p1'])).length };
    });
    expect(eager.scopes).toBe(0);
    expect(lazy).toEqual(eager);
  });

  // A run holding the scope has already written elsewhere, so main created it; then a page takes its name.
  const writtenThenDecoy = async (w: World) => {
    await w.call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays', key: 'holidays' });
    return decoy(w);
  };

  for (const ref of ['Proj:p1', 'proj:P1']) {
    it(`a read run reading "${ref}" is ambiguous with the scope, as before`, async () => {
      const { eager, lazy } = await both({ access: owner }, {}, async w => {
        await writtenThenDecoy(w);
        const result = await outcome(w.call('knowledge_read', held, { page: ref }).then(r => ({ body: r.page?.body })));
        return { result, scopes: (await w.store.getScopesByAddress(['proj:p1'])).length };
      });
      expect(eager.result).toMatch(/is ambiguous; use one of these refs: org:acme#proj:p1, proj:p1\./);
      expect(lazy.result).toEqual(eager.result);
      expect(lazy.scopes).toBe(0);
    });

    it(`a read run listing from "${ref}" is ambiguous with the scope, as before`, async () => {
      const { eager, lazy } = await both({ access: owner }, {}, async w => {
        await writtenThenDecoy(w);
        return outcome(w.call('knowledge_list', held, { from: ref }));
      });
      expect(eager).toMatch(/is ambiguous/);
      expect(lazy).toEqual(eager);
    });
  }

  it('searching a held scope that does not exist yet finds nothing, as an empty scope does', async () => {
    const { eager, lazy } = await both({ access: owner }, {}, async w => {
      await w.call('knowledge_page', held, {
        op: 'write',
        scope: 'org:acme',
        name: 'Holidays',
        key: 'holidays',
        body: 'holidays',
      });
      const { results } = await w.call('knowledge_search', held, { query: 'holidays', scope: ['proj:p1'] });
      return { results, scopes: (await w.store.getScopesByAddress(['proj:p1'])).length };
    });
    expect(eager.results).toEqual([]);
    expect(lazy).toEqual({ ...eager, scopes: 0 });
  });

  it('searching an unheld scope that does not exist is not found, as before', async () => {
    const { eager, lazy } = await both({ access: owner }, {}, async w =>
      outcome(w.call('knowledge_search', held, { query: 'x', scope: ['proj:p2'] })),
    );
    expect(eager).toMatch(/not found/);
    expect(lazy).toEqual(eager);
  });

  it('a read run reading a variant once the scope exists lists it once, as before', async () => {
    const { eager, lazy } = await both({ access: owner }, {}, async w => {
      await w.call('knowledge_page', held, { op: 'write', scope: 'proj:p1', name: 'Plan', key: 'plan' });
      await decoy(w);
      return outcome(w.call('knowledge_read', held, { page: 'Proj:p1' }));
    });
    expect(eager).toMatch(/use one of these refs: org:acme#proj:p1, proj:p1\./);
    expect(lazy).toEqual(eager);
  });

  it('a page that took the name before any run held the scope gives the same ambiguous refs, maybe reordered', async () => {
    const refsOf = (message: string) =>
      message
        .slice(message.indexOf('refs: ') + 6, -1)
        .split(', ')
        .sort();
    const { eager, lazy } = await both({ access: owner }, {}, async w => {
      await decoy(w);
      await w.call('knowledge_page', held, { op: 'write', scope: 'org:acme', name: 'Holidays', key: 'holidays' });
      return outcome(w.call('knowledge_read', held, { page: 'Proj:p1' }));
    });
    expect(eager).toMatch(/is ambiguous/);
    expect(lazy).toMatch(/is ambiguous/);
    expect(refsOf(lazy)).toEqual(refsOf(eager));
  });
});

describe('a deferred scope search before any write run (trade-offs)', () => {
  const outcome = (promise: Promise<Record<string, any>>) =>
    promise.then(
      result => result.results,
      (error: Error) => error.message,
    );

  it('a search scoped to the held scope is empty, where main has no scope yet and is not found', async () => {
    const { eager, lazy } = await both({ access: owner }, {}, w =>
      outcome(w.call('knowledge_search', held, { query: 'x', scope: ['proj:p1'] })),
    );
    expect(eager).toMatch(/"proj:p1" not found/);
    expect(lazy).toEqual([]);
  });

  it('a search mixing it with a missing scope names that one, where main names the held scope', async () => {
    const { eager, lazy } = await both({ access: owner }, {}, w =>
      outcome(w.call('knowledge_search', held, { query: 'x', scope: ['proj:p1', 'proj:zz'] })),
    );
    expect(eager).toMatch(/"proj:p1" not found/);
    expect(lazy).toMatch(/"proj:zz" not found/);
  });
});

describe('a deferred scope refusals leave no scope behind', () => {
  const outcome = (promise: Promise<Record<string, any>>) =>
    promise.then(
      () => 'ok',
      (error: Error) => error.message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>'),
    );
  const ownerOrg = { 'org:$orgId': { access: owner } } satisfies KnowledgeScopeDeclarations;
  const rows = async ({ store }: World) => (await store.getScopesByAddress(['proj:p1'])).length;

  for (const withDecoy of [false, true]) {
    for (const ref of ['proj:p1', 'Proj:p1', 'proj:P1', ' proj:p1']) {
      for (const op of ['delete', 'move', 'merge'] as const) {
        it(`${op} of "${ref}"${withDecoy ? ' with a page of that name' : ''} is refused as before, creating nothing`, async () => {
          const { eager, lazy } = await both({ access: owner }, ownerOrg, async w => {
            const id = withDecoy
              ? (
                  await w.call('knowledge_page', ['org:acme'], {
                    op: 'write',
                    scope: 'org:acme',
                    name: 'proj:p1',
                    key: 'proj:p1',
                    body: 'decoy',
                  })
                ).page.id
              : undefined;
            const { page: other } = await w.call('knowledge_page', held, {
              op: 'write',
              scope: 'org:acme',
              name: 'O',
              key: 'o',
            });
            const input =
              op === 'delete'
                ? { op, page: ref }
                : op === 'move'
                  ? { op, page: ref, scope: 'org:acme', parent: other.id }
                  : { op, page: ref, into: other.id };
            const result = sortRefs(await outcome(w.call('knowledge_page', held, input)));
            const page = id ? await w.store.getPage({ id, read: 'all' }) : undefined;
            return { result, decoy: id ? page?.body === 'decoy' && !page.deletedAt : null, rows: await rows(w) };
          });
          expect(eager.result).not.toBe('ok');
          expect({ ...lazy, rows: 1 }).toEqual(eager);
          expect(lazy.rows).toBe(0);
        });
      }
    }
  }

  it('merging a page into the scope is refused, creating nothing', async () => {
    const { eager, lazy } = await both({ access: owner }, ownerOrg, async w => {
      const { page } = await w.call('knowledge_page', held, {
        op: 'write',
        scope: 'org:acme',
        name: 'Src',
        key: 'src',
      });
      const result = await outcome(w.call('knowledge_page', held, { op: 'merge', page: page.id, into: 'proj:p1' }));
      const source = await w.store.getPage({ id: page.id, read: 'all' });
      return { refused: result !== 'ok', source: !!source && !source.deletedAt, rows: await rows(w) };
    });
    expect(eager).toEqual({ refused: true, source: true, rows: 1 });
    expect(lazy).toEqual({ refused: true, source: true, rows: 0 });
  });

  // Not deferred: not held, and no `self` owner rule. Main's merge-into creates it at editor, then refuses on owner.
  for (const withDecoy of [false, true]) {
    it(`merging into a declared, unheld scope${withDecoy ? ' with a page of its name' : ''} is refused as on main`, async () => {
      const w = await world({
        ...ownerOrg,
        'policy:$orgId': { access: [{ principal: 'org:$orgId', role: 'editor' }] },
      });
      const orgOnly = ['org:acme'];
      const decoyId = withDecoy
        ? (
            await w.call('knowledge_page', orgOnly, {
              op: 'write',
              scope: 'org:acme',
              name: 'policy:acme',
              key: 'policy:acme',
              body: 'decoy',
            })
          ).page.id
        : undefined;
      const { page } = await w.call('knowledge_page', orgOnly, {
        op: 'write',
        scope: 'org:acme',
        name: 'Src',
        key: 'src',
        body: 'src',
      });
      const result = await outcome(
        w.call('knowledge_page', orgOnly, { op: 'merge', page: page.id, into: 'policy:acme' }),
      );
      const source = await w.store.getPage({ id: page.id, read: 'all' });
      const decoyPage = decoyId ? await w.store.getPage({ id: decoyId, read: 'all' }) : undefined;
      expect(result).toBe('Merging a page across scopes needs owner on "policy:acme"; this run has editor there.');
      expect(source?.deletedAt).toBeFalsy();
      if (decoyId) {
        expect(decoyPage?.body).toBe('decoy');
        expect(decoyPage?.deletedAt).toBeFalsy();
      }
      expect((await w.store.getScopesByAddress(['policy:acme'])).length).toBe(1);
    });
  }
});
