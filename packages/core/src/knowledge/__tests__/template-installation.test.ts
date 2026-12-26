import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import type { InstallKnowledgeTemplate, KnowledgeTemplate } from '../index';
import { Knowledge, KnowledgeImporter } from '../index';
import { KnowledgeSemanticIndex } from '../semantic';

import { conceptEmbedder, MemoryVector } from './semantic-fixtures';

const parameters = z.strictObject({ title: z.string().min(1) });
const ref = { definition: 'support/desk', revision: '1', instanceId: 'local' };
const args = { title: 'Inbox' };
async function fixture(child = 'desk', deferred = true, malformed = false) {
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
          actions: [{ ...ref, definition: 'open', minimumRole: malformed ? JSON.parse('"invalid"') : 'viewer' }],
          children: [
            {
              ...ref,
              definition: child,
              instanceId: child.endsWith('foreign') ? 'external' : 'local',
              deferred,
              key: 'next',
              parameters: args,
            },
          ],
        }),
      },
    };
    async import() {}
  }
  class External extends KnowledgeImporter({ id: 'external', label: 'External' }) {
    templates = {
      foreign: {
        revision: '1',
        parameters,
        build: () => ({ name: 'Foreign', schema: 'records', type: 'desk', properties: args }),
      },
    };
    async import() {}
  }
  const scope = 'org:test';
  const instance = new Support({ id: 'local', target: 'org:test#root' });
  const vector = new MemoryVector();
  const kb = new Knowledge({
    vector,
    embedder: conceptEmbedder({ fail: false, calls: 0 }),
    storage: new InMemoryStore(),
    scopes: { 'org:$id': { access: [{ principal: 'self', role: 'owner' }] } },
    tools: true,
    importers: [instance, new External({ id: 'external', target: 'org:test#root' })],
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
    revise(role: 'viewer' | 'owner') {
      const template = instance.templates.desk!;
      const build = template.build;
      instance.actions.open.revision = '2';
      instance.templates.desk = {
        ...template,
        revision: '2',
        build: params => ({
          ...build(params),
          body: 'Version two',
          actions: [{ ...ref, definition: 'open', minimumRole: role, revision: '2' }],
          children: [{ ...ref, revision: '2', key: 'next', deferred: true, parameters: args }],
        }),
      };
    },
    input,
    vector,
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

it('requires exact review and role delta, then replays the recorded receipt', async () => {
  const f = await fixture();
  f.enable();
  const install = await f.kb.installTemplate(f.input);
  const request = { installation: f.input, revision: '2' };
  f.revise('owner');
  const before = await f.children();
  const review = await f.kb.upgradeTemplate(request);
  expect(review).toMatchObject({ deferred: [{ key: 'next', revision: '2', parameters: args }] });
  expect(review.permissions).toEqual([{ pageId: install.pages[0]!.id, action: null, from: 'viewer', to: 'owner' }]);
  await expect(f.kb.upgradeTemplate(request, { ...review, permissions: [] })).rejects.toThrow(/review/);
  await expect(f.kb.upgradeTemplate(request, { ...review, digest: 'stale' })).rejects.toThrow(/review/);
  expect(await f.children()).toEqual(before);
  const result = await f.kb.upgradeTemplate(request, review);
  expect(result).toMatchObject({ receipt: { id: install.id, revision: '2' } });
  const after = await f.children();
  expect(after[0]).toMatchObject({ body: 'Version two', actionBindings: [{ minimumRole: 'owner', revision: '2' }] });
  expect(await f.kb.upgradeTemplate(request, review)).toEqual(result);
  expect(await f.children()).toEqual(after);
});
it('blocks preview and apply after a local edit', async () => {
  const f = await fixture();
  f.enable();
  await f.kb.installTemplate(f.input);
  f.revise('viewer');
  const request = { installation: f.input, revision: '2' };
  const review = await f.kb.upgradeTemplate(request);
  await f.kb.upsertPage({ scope: 'org:test', path: 'root/inbox', name: 'Custom', body: 'keep' });
  await expect(f.kb.upgradeTemplate(request)).rejects.toThrow(/local edit/);
  await expect(f.kb.upgradeTemplate(request, review)).rejects.toThrow(/local edit/);
  expect((await f.children())[0]?.body).toBe('keep');
});

it('rolls back invalid action roles instead of substituting the floor', async () => {
  const f = await fixture('desk', true, true);
  f.enable();
  await expect(f.kb.installTemplate(f.input)).rejects.toThrow(/minimum role/);
  expect(await f.children()).toEqual([]);
});
it('installs the same foreign child only when qualified', async () => {
  const f = await fixture('external/foreign', false);
  f.enable();
  const receipt = await f.kb.installTemplate(f.input);
  expect(receipt.pages[1]?.definition).toBe('external/foreign');
});

it('withholds both receipts after the installed page disappears', async () => {
  const f = await fixture();
  f.enable();
  const installed = await f.kb.installTemplate(f.input);
  f.revise('viewer');
  const request = { installation: f.input, revision: '2' };
  const review = await f.kb.upgradeTemplate(request);
  await f.kb.upgradeTemplate(request, review);
  const id = installed.pages[0]!.id;
  const page = await f.store.getPage({ id, read: 'all' });
  await f.store.deletePage({ id, expectedVersion: page!.version, deletedBy: 'agent:a' });
  await expect(f.kb.installTemplate(f.input)).rejects.toThrow(/installation access/);
  await expect(f.kb.upgradeTemplate(request, review)).rejects.toThrow(/installation access/);
});

it.each(['installation', 'upgrade'])('rechecks %s access after projection', async mode => {
  const f = await fixture();
  f.enable();
  const installed = await f.kb.installTemplate(f.input);
  f.revise('viewer');
  const request = { installation: f.input, revision: '2' };
  const review = await f.kb.upgradeTemplate(request);
  const id = installed.pages[0]!.id;
  let removed = false;
  // An unchanged page writes no vector, so remove access from the indexing step itself.
  vi.spyOn(KnowledgeSemanticIndex.prototype, 'indexPage').mockImplementationOnce(async () => {
    const page = await f.store.getPage({ id, read: 'all' });
    await f.store.deletePage({ id, expectedVersion: page!.version, deletedBy: 'agent:a' });
    removed = true;
    return 0;
  });
  const operation = mode === 'installation' ? f.kb.installTemplate(f.input) : f.kb.upgradeTemplate(request, review);
  await expect(operation).rejects.toThrow(/installation access/);
  expect(removed).toBe(true);
});
