import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { pgKnowledgeTransactionClient } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const pool = new Pool({ connectionString });
const schemaName = `knowledge_page_policy_${Date.now()}`;
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

it('keeps a saved sensitive revision restricted after the current type becomes ordinary', async () => {
  const storage = new PostgresStore({ id: 'policy', pool, schemaName });
  const scope = 'team:a';
  const scopes = {
    ...knowledgeMemoryScopes(),
    'team:$t': { access: [{ principal: 'resource:bob', role: 'viewer' as const }] },
  };
  const previous = new Knowledge({
    storage,
    scopes,
    propertySchemas: { records: { revision: 'v1', types: { pay: { label: 'Pay', sensitive: true } } } },
  });
  const { page: protectedPage } = await previous.upsertPage({
    scope,
    path: 'old',
    name: 'Old',
    schema: 'records',
    type: 'pay',
  });
  const current = new Knowledge({
    storage,
    scopes,
    propertySchemas: { records: { revision: 'v2', types: { pay: { label: 'Pay' } } } },
  });
  const { page: ordinary } = await current.upsertPage({ scope, path: 'ordinary', name: 'Ordinary' });
  const store = await current.getStorage();
  await store.transaction(async snapshot => {
    await pgKnowledgeTransactionClient(snapshot).none('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const policy = await current.resolvePagePolicy({
      snapshot,
      principals: ['resource:bob'],
      read: { addresses: [scope], children: [], prefixes: [] },
    });
    expect(policy.unresolvedSchemaNames).toEqual([]);
    expect(policy.restricted).toBe(true);
    expect(policy.visiblePageIds).toEqual([ordinary.id]);
    expect(policy.typedPageRoles).not.toHaveProperty(protectedPage.id);
  });
});
