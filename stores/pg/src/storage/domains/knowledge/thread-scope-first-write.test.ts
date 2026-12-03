import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const pool = new Pool({ connectionString });
const schemaName = `knowledge_thread_first_write_${Date.now()}`;
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

describe('Knowledge Memory thread and resource scopes on Postgres', () => {
  it('are created by the first write into the thread, resource first, while the tenant is created at write start', async () => {
    const storage = new PostgresStore({ id: 'thread-first-write', pool, schemaName });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const tools = knowledge.createTools({ principals: ['org:acme', 'resource:u-1', 'thread:t-1'] });
    const page = (input: Record<string, unknown>) =>
      tools.knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

    await page({ op: 'write', scope: 'org:acme', name: 'Holidays' });
    expect(
      (await store.getScopesByAddress(['org:acme', 'resource:u-1', 'thread:t-1'])).map(s => s.address).sort(),
    ).toEqual(['org:acme']);

    const { page: plan } = await page({ op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });
    const [org] = await store.getScopesByAddress(['org:acme']);
    const [thread] = await store.getScopesByAddress(['thread:t-1']);
    const [resource] = await store.getScopesByAddress(['resource:u-1']);
    expect(resource?.parentId).toBe(org!.id);
    expect(thread?.parentId).toBe(resource!.id);
    expect((await store.getPageByPath({ scopeId: thread!.id, path: ['plan'], read: 'all' }))?.id).toBe(plan.id);
  });

  it('late-links an existing unlinked thread under the resource on a later write run holding both (#29775)', async () => {
    const storage = new PostgresStore({ id: 'thread-late-link', pool, schemaName });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const write = (principals: string[], input: Record<string, unknown>) =>
      knowledge.createTools({ principals }).knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

    await write(['thread:t-late'], { op: 'write', scope: 'thread:t-late', name: 'Plan' });
    expect((await store.getScopesByAddress(['thread:t-late']))[0]?.parentId ?? null).toBeNull();

    await write(['resource:u-late', 'thread:t-late'], { op: 'write', scope: 'resource:u-late', name: 'Prefs' });
    const [thread] = await store.getScopesByAddress(['thread:t-late']);
    const [resource] = await store.getScopesByAddress(['resource:u-late']);
    expect(thread?.parentId).toBe(resource!.id);
  });

  it('late-links a resource first written without the tenant once a write run holds both (#29775)', async () => {
    const storage = new PostgresStore({ id: 'resource-late-link', pool, schemaName });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const write = (principals: string[], input: Record<string, unknown>) =>
      knowledge.createTools({ principals }).knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

    await write(['resource:u-rl'], { op: 'write', scope: 'resource:u-rl', name: 'Prefs' });
    expect((await store.getScopesByAddress(['resource:u-rl']))[0]?.parentId ?? null).toBeNull();

    await write(['org:rl', 'resource:u-rl'], { op: 'write', scope: 'org:rl', name: 'Holidays' });
    const [resource] = await store.getScopesByAddress(['resource:u-rl']);
    const [org] = await store.getScopesByAddress(['org:rl']);
    expect(resource?.parentId).toBe(org!.id);
  });

  it('concurrent first writes into a new thread create one resource and one thread under it', async () => {
    const storage = new PostgresStore({ id: 'thread-race', pool, schemaName });
    const principals = ['org:race', 'resource:u-race', 'thread:t-race'];
    // Separate Knowledge instances: no shared in-process state, only the database orders them.
    const writers = await Promise.all(
      [0, 1, 2, 3].map(async () => new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() })),
    );
    const results = await Promise.allSettled(
      writers.map((knowledge, i) =>
        knowledge.createTools({ principals }).knowledge_page!.execute!(
          { op: 'write', scope: 'thread:t-race', name: `Plan ${i}` } as never,
          {} as never,
        ),
      ),
    );
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);

    const { rows } = await pool.query(
      `SELECT address FROM "${schemaName}".mastra_knowledge_pages WHERE address = ANY($1)`,
      [['org:race', 'resource:u-race', 'thread:t-race']],
    );
    expect(rows.map((r: any) => r.address).sort()).toEqual(['org:race', 'resource:u-race', 'thread:t-race']);
    const store = await writers[0]!.getStorage();
    const [org] = await store.getScopesByAddress(['org:race']);
    const [resource] = await store.getScopesByAddress(['resource:u-race']);
    const [thread] = await store.getScopesByAddress(['thread:t-race']);
    expect(resource?.parentId).toBe(org!.id);
    expect(thread?.parentId).toBe(resource!.id);
  });

  it('a search scoped to the thread before its first write finds nothing (an empty scope id list is no filter here)', async () => {
    const storage = new PostgresStore({ id: 'thread-search', pool, schemaName });
    const knowledge = new Knowledge({ storage, tools: { read: true, write: true }, scopes: knowledgeMemoryScopes() });
    const tools = knowledge.createTools({ principals: ['org:acme', 'resource:u-s', 'thread:t-s'] });
    await tools.knowledge_page!.execute!(
      { op: 'write', scope: 'org:acme', name: 'Holidays', body: 'holidays' } as never,
      {} as never,
    );
    const { results } = (await tools.knowledge_search!.execute!(
      { query: 'holidays', scope: ['thread:t-s'] } as never,
      {} as never,
    )) as any;
    expect(results).toEqual([]);
  });
});
