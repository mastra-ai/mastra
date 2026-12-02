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

describe('Knowledge Memory thread scope on Postgres', () => {
  it('is created by the first write into it, while every other held scope is created at write start', async () => {
    const storage = new PostgresStore({ id: 'thread-first-write', pool, schemaName });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const tools = knowledge.createTools({ principals: ['org:acme', 'resource:u-1', 'thread:t-1'] });
    const page = (input: Record<string, unknown>) =>
      tools.knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

    await page({ op: 'write', scope: 'org:acme', name: 'Holidays' });
    expect(
      (await store.getScopesByAddress(['org:acme', 'resource:u-1', 'thread:t-1'])).map(s => s.address).sort(),
    ).toEqual(['org:acme', 'resource:u-1']);

    const { page: plan } = await page({ op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });
    const [thread] = await store.getScopesByAddress(['thread:t-1']);
    const [resource] = await store.getScopesByAddress(['resource:u-1']);
    expect(thread?.parentId).toBe(resource!.id);
    expect((await store.getPageByPath({ scopeId: thread!.id, path: ['plan'], read: 'all' }))?.id).toBe(plan.id);
  });
});
