import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { MastraCompositeStore } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

describe('knowledge_page create with a path in name, on Postgres', () => {
  it('two creates under the same missing parent make it once and both land under it', async () => {
    const knowledge = new Knowledge({
      storage: new MastraCompositeStore({ id: 'page-path-race', domains: { knowledge: store } }),
      tools: true,
      scopes: knowledgeMemoryScopes(),
    });
    const tools = knowledge.createTools({ principals: ['org:acme'] });
    const create = (name: string) =>
      tools.knowledge_page!.execute!({ op: 'write', scope: 'org:acme', name } as never, {} as never) as Promise<any>;

    // Hold both creates at their lookup of "shared" until both have seen it missing.
    const lookup = store.getPageByPath.bind(store);
    let arrived = 0;
    let release!: () => void;
    const bothMissed = new Promise<void>(resolve => (release = resolve));
    const spy = vi.spyOn(store, 'getPageByPath').mockImplementation(async input => {
      const found = await lookup(input);
      if (input.path.join('/') === 'shared' && arrived < 2) {
        if (++arrived === 2) release();
        await bothMissed;
      }
      return found;
    });
    const create$ = vi.spyOn(store, 'createPage');

    const [x, y] = await Promise.all([create('shared/x'), create('shared/y')]);
    spy.mockRestore();

    expect(arrived).toBe(2);
    // Both tried to make "shared"; the store let one in and the other reused it.
    expect(create$.mock.calls.filter(([input]) => input.key === 'shared')).toHaveLength(2);
    expect([x.page.ref, y.page.ref].sort()).toEqual(['org:acme#shared/x', 'org:acme#shared/y']);
    const [scope] = await store.getScopesByAddress(['org:acme']);
    const top = await store.listChildPages({ parentId: scope!.id, read: 'all' });
    expect(top.pages.map(page => page.key)).toEqual(['shared']);
    const under = await store.listChildPages({ parentId: top.pages[0]!.id, read: 'all' });
    expect(under.pages.map(page => page.name).sort()).toEqual(['x', 'y']);
  });
});
