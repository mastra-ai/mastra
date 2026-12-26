import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { afterAll, expect, it } from 'vitest';

import { LibSQLStore } from '../../index';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-page-policy-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('keeps a saved sensitive revision restricted after the current type becomes ordinary', async () => {
  const storage = new LibSQLStore({ id: 'policy', url: `file:${join(dir, 'policy.db')}` });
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
