import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { MastraCompositeStore } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from '.';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_page_path_race_${process.pid}`;
const store = new KnowledgePG({ pool, schemaName });

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  await store.init();
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

function tools() {
  const knowledge = new Knowledge({
    storage: new MastraCompositeStore({ id: 'page-path-race', domains: { knowledge: store } }),
    tools: true,
    scopes: knowledgeMemoryScopes(),
  });
  const built = knowledge.createTools({ principals: ['org:acme'] });
  return (input: Record<string, unknown>) =>
    built.knowledge_page!.execute!({ op: 'write', scope: 'org:acme', ...input } as never, {} as never) as Promise<any>;
}

/** The pages under the scope's top-level page `top`, as name paths. */
async function tree(top: string): Promise<string[]> {
  const [scope] = await store.getScopesByAddress(['org:acme']);
  const out: string[] = [];
  const walk = async (parentId: string, prefix: string) => {
    for (const page of (await store.listChildPages({ parentId, read: 'all' })).pages) {
      out.push(prefix + page.name);
      await walk(page.id, `${prefix}${page.name}/`);
    }
  };
  if (scope) await walk(scope.id, '');
  return out.filter(path => path === top || path.startsWith(`${top}/`)).sort();
}

/**
 * Holds every create's in-transaction lookup of `path` (made on a transaction view, not `store`)
 * until `count` of them have seen it missing.
 */
function holdLookups(path: string, count: number) {
  const lookup = KnowledgePG.prototype.getPageByPath;
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>(resolve => (release = resolve));
  const spy = vi
    .spyOn(KnowledgePG.prototype, 'getPageByPath')
    .mockImplementation(async function (this: KnowledgePG, input) {
      const found = await lookup.call(this, input);
      if (this !== store && input.path.join('/') === path && arrived < count) {
        if (++arrived === count) release();
        await all;
      }
      return found;
    });
  return { spy, arrived: () => arrived };
}

describe('knowledge_page create with a path in name, on Postgres', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('two creates under the same missing parent make it once and both land under it', async () => {
    const create = tools();
    const held = holdLookups('shared', 2);
    const create$ = vi.spyOn(KnowledgePG.prototype, 'createPage');

    const [x, y] = await Promise.all([create({ name: 'shared/x' }), create({ name: 'shared/y' })]);
    held.spy.mockRestore();

    expect(held.arrived()).toBe(2);
    // Both tried to make "shared"; the store let one in and the other reused it.
    expect(create$.mock.calls.filter(([input]) => input.key === 'shared')).toHaveLength(2);
    expect([x.page.ref, y.page.ref].sort()).toEqual(['org:acme#shared/x', 'org:acme#shared/y']);
    expect(await tree('shared')).toEqual(['shared', 'shared/x', 'shared/y']);
  });

  it('a second create of the same page at the same moment is refused as already existing', async () => {
    const create = tools();
    const held = holdLookups('same', 2);

    const results = await Promise.allSettled([create({ name: 'same/x' }), create({ name: 'same/x' })]);
    held.spy.mockRestore();

    expect(held.arrived()).toBe(2);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(String(refused.reason)).toContain('"same/x" already exists at that path');
    expect(await tree('same')).toEqual(['same', 'same/x']);
  });

  it('a page the store refuses after its new parents are made writes nothing', async () => {
    const create = tools();
    const createPage = KnowledgePG.prototype.createPage;
    vi.spyOn(KnowledgePG.prototype, 'createPage').mockImplementation(function (this: KnowledgePG, input) {
      if (input.key === 'leaf') return Promise.reject(new Error('store refused the page'));
      return createPage.call(this, input);
    });
    await expect(create({ name: 'p/r/leaf' })).rejects.toThrow('store refused the page');
    expect(await tree('p')).toEqual([]);
  });
});
