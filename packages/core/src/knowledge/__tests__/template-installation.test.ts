import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import type { InstallKnowledgeTemplate, KnowledgeTemplate } from '../index';
import { Knowledge, KnowledgeImporter } from '../index';

const parameters = z.strictObject({ title: z.string().min(1) });
const ref = { definition: 'support/desk', revision: '1', instanceId: 'local' };
const args = { title: 'Inbox' };
async function fixture(child = 'desk', deferred = true) {
  class Support extends KnowledgeImporter({ id: 'support', label: 'Support' }) {
    actions = {
      open: {
        description: 'Open',
        revision: '1',
        timeoutMs: 1000,
        inputSchema: z.object({}),
        outputSchema: z.string(),
        execute: async () => 'opened',
      },
    };
    templates: Record<string, KnowledgeTemplate> = {
      desk: {
        revision: '1',
        parameters,
        build: input => ({
          name: parameters.parse(input).title,
          schema: 'records',
          type: 'desk',
          properties: { title: parameters.parse(input).title },
          actions: [{ ...ref, definition: 'open', minimumRole: 'viewer' }],
          children: [{ ...ref, definition: child, deferred, key: 'next', parameters: args }],
        }),
      },
    };
    async import() {}
  }
  const scope = 'org:test';
  const kb = new Knowledge({
    storage: new InMemoryStore(),
    scopes: { 'org:$id': { access: [{ principal: 'self', role: 'owner' }] } },
    tools: true,
    importers: [new Support({ id: 'local', target: 'org:test#root' })],
    propertySchemas: {
      records: {
        strict: true,
        revision: '1',
        types: {
          desk: {
            propertiesSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
          },
        },
      },
    },
  });
  const store = await kb.getStorage();
  const { page } = await kb.upsertPage({ scope, path: 'root', name: 'Root' });
  const input: InstallKnowledgeTemplate = {
    ...ref,
    parameters: args,
    principals: [scope],
    key: 'inbox',
    parentId: page.id,
    expectedVersion: page.version,
    requestId: 'install',
  };
  function enable() {
    const ledger = new Map<string, string>();
    vi.spyOn(store, 'getCapabilities').mockReturnValue({ ...store.getCapabilities(), coordinationV1: true });
    const transaction = store.transaction.bind(store);
    vi.spyOn(store, 'transaction').mockImplementation(fn =>
      transaction(async tx => {
        const spy = vi.spyOn(tx, 'coordination', 'get').mockReturnValue({
          read: async key => ledger.get(key) ?? null,
          insert: async (key, value) => {
            if (ledger.has(key)) return false;
            ledger.set(key, value);
            return true;
          },
        });
        try {
          return await fn(tx);
        } finally {
          spy.mockRestore();
        }
      }),
    );
  }
  return {
    input,
    kb,
    store,
    enable,
    children: async () => (await store.listChildPages({ parentId: page.id, read: 'all' })).pages,
  };
}

it('refuses unsupported stores', async () => {
  const f = await fixture();
  await expect(f.kb.installTemplate(f.input)).rejects.toThrow(/template installation/);
});
it('reserves without publishing, confirms once and preserves typed edits on retry', async () => {
  const f = await fixture();
  f.enable();
  const input = { ...f.input, provisioningId: 'job' };
  const prior = await f.kb.installTemplate(input);
  expect(prior.status).toBe('pending');
  expect(await f.children()).toEqual([]);
  await expect(f.kb.installTemplate(input, 'other')).rejects.toThrow();
  const ready = await f.kb.installTemplate(input, 'job');
  expect(ready.id).toBe(prior.id);
  expect(ready.pages).toHaveLength(1);
  const id = ready.pages[0]!.id;
  const row = await f.store.getPage({ id, read: 'all' });
  expect(row).toMatchObject({ type: 'desk', properties: args });
  await f.kb.upsertPage({ scope: 'org:test', path: 'root/inbox', name: 'Customized', body: 'keep' });
  expect(await f.kb.installTemplate(input)).toEqual(ready);
  expect(await f.store.getPage({ id, read: 'all' })).toMatchObject({ name: 'Customized', body: 'keep' });
  await expect(f.kb.installTemplate({ ...input, key: 'other' })).rejects.toThrow();
});
it('expands deferred self references only on explicit installation at each depth', async () => {
  const f = await fixture();
  f.enable();
  let input = f.input;
  for (let i = 0; i < 3; i++) {
    const result = await f.kb.installTemplate(input);
    expect(result.pages).toHaveLength(1);
    input = { ...input, ...result.deferred[0]!, expectedVersion: result.pages[0]!.version, requestId: `level-${i}` };
  }
});
it.each(['desk', 'foreign'])('rolls back invalid eager child %s', async child => {
  const f = await fixture(child, false);
  f.enable();
  await expect(f.kb.installTemplate(f.input)).rejects.toThrow();
  expect(await f.children()).toEqual([]);
});
it('rejects invalid parameters, wrong revision, stale parent and wrong principal without writing', async () => {
  const f = await fixture();
  f.enable();
  for (const change of [
    { parameters: { title: 1 } },
    { revision: '2' },
    { expectedVersion: 9 },
    { principals: ['org:other'] },
  ])
    await expect(f.kb.installTemplate({ ...f.input, ...change })).rejects.toThrow();
  expect(await f.children()).toEqual([]);
});
