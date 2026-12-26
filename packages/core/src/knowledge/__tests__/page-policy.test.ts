import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge, KnowledgeUnsupportedCapabilityError } from '../index';

import { KnowledgeRun } from '../run';
import { KnowledgeScopeRuntime } from '../scope-runtime';

const scope = 'resource:lab';
const scopes = {
  ...knowledgeMemoryScopes(),
  'resource:$resourceId': {
    access: [{ principal: 'self', role: 'editor' as const }],
    pageTypeAccess: {
      'records:private': { access: [{ principal: 'self', role: 'viewer' as const }] },
      'records:hidden': { inheritAccess: false, access: [] },
    },
  },
};
const records = {
  revision: 'v1',
  types: { entry: { label: 'Entry' }, private: { label: 'Private', sensitive: true }, hidden: { label: 'Hidden' } },
};
const read = { addresses: [scope], prefixes: [], children: [] };
async function fixture() {
  const storage = new InMemoryStore();
  const kb = new Knowledge({ storage, scopes, tools: true, propertySchemas: { records } });
  const snapshot = await kb.getStorage();
  async function put(path: string, type?: string) {
    return (
      await kb.upsertPage({
        scope,
        path,
        name: path.split('/').at(-1)!,
        body: path,
        ...(type ? { schema: 'records', type } : {}),
      })
    ).page;
  }
  const entry = await put('entry', 'entry');
  const child = await put('entry/child');
  const secret = await put('private', 'private');
  const folder = await put('folder');
  const target = await put('target');
  const hidden = await put('folder/hidden', 'hidden');
  const input = { snapshot, principals: [scope], read };
  const tools = kb.createTools({ principals: [scope] });
  const call = (name: string, input: unknown) => tools[name]!.execute!(input as never, {} as never);
  return { kb, storage, snapshot, entry, child, secret, folder, target, hidden, input, call };
}

it('uses only the supplied snapshot and intersects the caller ceiling', async () => {
  const { kb, input, entry, secret, hidden, child, call } = await fixture();
  const root = vi.spyOn(kb, 'getStorage').mockRejectedValue(new Error('root storage'));
  const result = await kb.resolvePagePolicy(input);
  expect(result.typedPageRoles).toEqual({ [entry.id]: 'editor', [secret.id]: 'viewer' });
  expect(result.visiblePageIds).not.toContain(hidden.id);
  expect(result.projectionEdges[child.id]?.parentId).toBe(entry.id);
  expect((await kb.resolvePagePolicy({ ...input, read: { ...read, visiblePageIds: [] } })).visiblePageIds).toEqual([]);
  expect((await kb.resolvePagePolicy({ ...input, read: { ...read, addresses: [] } })).visiblePageIds).toEqual([]);
  root.mockRestore();
  await call('knowledge_page', { op: 'write', page: entry.id, body: 'changed' });
});

it('resolves saved revisions and hides only unresolved branches', async () => {
  const { storage, input, entry, child, folder } = await fixture();
  const next = new Knowledge({ storage, scopes, propertySchemas: { records: { ...records, revision: 'v2' } } });
  expect((await next.resolvePagePolicy(input)).typedPageRoles[entry.id]).toBe('editor');
  vi.spyOn(input.snapshot, 'getSchemas').mockResolvedValue({ records: { types: 42 } });
  const result = await next.resolvePagePolicy(input);
  expect(result.unresolvedSchemaNames).toContain('records');
  expect(result.visiblePageIds).toContain(folder.id);
  for (const id of [entry.id, child.id]) expect(result.visiblePageIds).not.toContain(id);
});

async function remote() {
  const f = await fixture();
  const { kb, input, snapshot } = f;
  const { unresolvedSchemaNames, ...projection } = await kb.resolvePagePolicy(input);
  expect(unresolvedSchemaNames).toEqual([]);
  vi.spyOn(snapshot, 'getCapabilities').mockReturnValue({
    ...snapshot.getCapabilities(),
    pageProjectionsV1: false,
    remotePagePolicy: true,
  });
  const hook = vi.fn(async () => ({ ...projection, policyVersion: 'v1' }));
  snapshot.resolvePagePolicy = hook;
  const get = snapshot.getPage.bind(snapshot);
  const pageRead = vi.spyOn(snapshot, 'getPage').mockImplementation(async args => {
    const row = await get(args);
    if (row?.type) delete row.schemaBinding;
    return row;
  });
  return { ...f, hook, projection, pageRead };
}

it('reads allowed typed pages and descendants remotely by ID and path without bindings', async () => {
  const { entry, child, call, hook, snapshot } = await remote();
  const list = vi.spyOn(snapshot, 'listPages');
  for (const [page, body] of [
    [entry.id, 'entry'],
    [child.id, 'entry/child'],
    [`${scope}#entry`, 'entry'],
    [`${scope}#entry/child`, 'entry/child'],
  ])
    await expect(call('knowledge_read', { page })).resolves.toMatchObject({ page: { body } });
  expect(hook).toHaveBeenCalledWith(expect.objectContaining({ principals: [scope] }));
  expect(list).not.toHaveBeenCalled();
});

it('propagates stale direct reads without retrying or reporting not found', async () => {
  const { pageRead, entry, call, projection } = await remote();
  const stale = Object.assign(new Error('stale policy'), { status: 409 });
  const get = pageRead.mockRejectedValue(stale);
  await expect(call('knowledge_read', { page: entry.id })).rejects.toBe(stale);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(
    expect.objectContaining({
      id: entry.id,
      read: expect.objectContaining({
        policyVersion: 'v1',
        visiblePageIds: projection.visiblePageIds,
        projectionEdges: projection.projectionEdges,
      }),
    }),
  );
});

it('never falls back to enumeration when a remote lacks a hook or a role', async () => {
  const { hook, snapshot, entry, call, projection } = await remote();
  hook.mockResolvedValue({ ...projection, typedPageRoles: {}, policyVersion: 'v1' });
  await expect(call('knowledge_read', { page: entry.id })).rejects.toThrow();
  delete snapshot.resolvePagePolicy;
  await expect(call('knowledge_read', { page: entry.id })).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
});

it.each(['merge', 'delete', 'write'])('refuses remote %s even when a typed child is invisible', async op => {
  const { call, folder, entry, target } = await remote();
  const input =
    op === 'merge'
      ? { op, page: folder.id, into: target.id }
      : op === 'delete'
        ? { op, page: folder.id }
        : { op, page: entry.id, body: 'changed' };
  await expect(call('knowledge_page', input)).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
});

it('hides a mismatched client schema without hiding plain pages', async () => {
  const { kb, input, folder, entry, child } = await fixture();
  const result = await kb.resolvePagePolicy({ ...input, schemaFingerprints: { records: 'different' } });
  expect(result.unresolvedSchemaNames).toEqual(['records']);
  expect(result.visiblePageIds).toContain(folder.id);
  expect(result.visiblePageIds).not.toContain(entry.id);
  expect(result.visiblePageIds).not.toContain(child.id);
});
it('refuses a remote answer without a policy version', async () => {
  const { hook, call, entry, projection } = await remote();
  hook.mockResolvedValue({ ...projection, policyVersion: '' });
  await expect(call('knowledge_read', { page: entry.id })).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
});

const team = 'team:a';
const teamScopes = {
  ...knowledgeMemoryScopes(),
  'team:$t': {
    access: [
      { principal: 'self', role: 'editor' as const },
      { principal: 'resource:bob', role: 'viewer' as const },
    ],
  },
};
async function teamPolicy(sensitive: boolean, count = 1) {
  const storage = new InMemoryStore();
  const make = (revision: string, marked: boolean) =>
    new Knowledge({
      storage,
      scopes: teamScopes,
      tools: true,
      propertySchemas: {
        records: { revision, types: { pay: { label: 'Pay', ...(marked ? { sensitive: true as const } : {}) } } },
      },
    });
  const previous = make('v1', sensitive);
  for (let i = 0; i < count; i++)
    await previous.upsertPage({
      scope: team,
      path: `pay-${i}`,
      name: `Pay ${i}`,
      schema: 'records',
      type: 'pay',
      body: 'saved pay',
    });
  const kb = make('v2', false);
  const snapshot = await kb.getStorage();
  const input = { snapshot, principals: ['resource:bob'], read: { ...read, addresses: [team] } };
  return { kb, snapshot, input };
}
it('consults remote policy when only the saved revision marks the type sensitive', async () => {
  const { kb, snapshot, input } = await teamPolicy(true);
  const answer = await kb.resolvePagePolicy(input);
  vi.spyOn(snapshot, 'getCapabilities').mockReturnValue({
    ...snapshot.getCapabilities(),
    pageProjectionsV1: false,
    remotePagePolicy: true,
  });
  const hook = vi.fn(async () => ({ ...answer, policyVersion: 'v2' }));
  snapshot.resolvePagePolicy = hook;
  const tool = kb.createTools({ principals: input.principals }).knowledge_read!;
  await expect(tool.execute!({ page: 'team:a#pay-0' } as never, {} as never)).rejects.toThrow(/not found/);
  expect(hook).toHaveBeenCalledOnce();
  expect(answer.restricted).toBe(true);
});
it('keeps scope-only writes with unprotected records but never on a missing restriction flag', async () => {
  const { kb, snapshot, input } = await teamPolicy(false);
  const answer = await kb.resolvePagePolicy({ ...input, principals: [team] });
  expect(answer.restricted).toBe(false);
  vi.spyOn(snapshot, 'getCapabilities').mockReturnValue({
    ...snapshot.getCapabilities(),
    pageProjectionsV1: false,
    remotePagePolicy: true,
  });
  const { restricted, ...projection } = answer;
  snapshot.resolvePagePolicy = async () => ({ ...projection, policyVersion: 'v2' });
  const tool = kb.createTools({ principals: [team] }).knowledge_page!;
  const write = () => tool.execute!({ op: 'write', scope: team, name: 'Plain', body: 'plain' } as never, {} as never);
  await expect(write()).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  snapshot.resolvePagePolicy = async () => ({ ...projection, restricted, policyVersion: 'v2' });
  await expect(write()).resolves.toBeDefined();
  const direct = snapshot.getPage.bind(snapshot);
  const get = vi.spyOn(snapshot, 'getPage').mockImplementation(async args => {
    const row = await direct(args);
    if (row?.type) delete row.schemaBinding;
    return row;
  });
  const lookup = kb.createTools({ principals: [team] }).knowledge_read!;
  await expect(lookup.execute!({ page: projection.visiblePageIds[0] } as never, {} as never)).resolves.toMatchObject({
    page: { body: 'saved pay' },
  });
  expect(get).toHaveBeenCalledWith(expect.objectContaining({ read: expect.objectContaining({ policyVersion: 'v2' }) }));
});
it.each([1, 30])('reads registrations and saved definitions once per snapshot for %i pages', async count => {
  const { kb, snapshot, input } = await teamPolicy(false, count);
  const schemas = vi.spyOn(snapshot, 'getSchemas');
  const definitions = vi.spyOn(snapshot, 'listSchemaDefinitions');
  expect((await kb.resolvePagePolicy(input)).visiblePageIds).toHaveLength(count);
  expect(schemas).toHaveBeenCalledOnce();
  expect(definitions).toHaveBeenCalledOnce();
});
async function firstWrite(remote: boolean, restrictSecond = false) {
  const snapshot = (await new InMemoryStore().getStore('knowledge'))!;
  await snapshot.init();
  const runtime = new KnowledgeScopeRuntime(
    { ...teamScopes, 'project:$p': { belongsTo: 'team:$t', access: [{ principal: 'team:$t', role: 'viewer' }] } },
    async () => snapshot,
    () => {},
  );
  if (remote) {
    vi.spyOn(snapshot, 'getCapabilities').mockReturnValue({
      ...snapshot.getCapabilities(),
      pageProjectionsV1: false,
      remotePagePolicy: true,
    });
    vi.spyOn(snapshot, 'usePlainPageFilter').mockReturnValue(false);
    let calls = 0;
    snapshot.resolvePagePolicy = async () => ({
      visiblePageIds: [],
      projectionEdges: {},
      typedPageRoles: {},
      policyVersion: 'revision',
      restricted: ++calls === 2 && restrictSecond,
    });
  }
  const run = await KnowledgeRun.start(runtime, snapshot, undefined, { write: true, principals: [team] });
  const [parent] = await snapshot.getScopesByAddress([team]);
  expect(run.read.children).toEqual([{ declaration: 'project:$p', parentId: parent!.id }]);
}
it('refreshes child grants after the first remote write materializes a parent', async () => {
  await firstWrite(false);
  await firstWrite(true);
});
it('refuses a restriction added during scope materialization', async () => {
  await expect(firstWrite(true, true)).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
});

it('loads the parent of a shared scope only once per snapshot', async () => {
  const kb = new Knowledge({
    storage: new InMemoryStore(),
    scopes: {
      ...teamScopes,
      'project:$p': { belongsTo: 'team:$t', access: [{ principal: 'team:$t', role: 'viewer' }] },
    },
    propertySchemas: { records },
  });
  const snapshot = await kb.getStorage();
  const provenance = { author: 'host' };
  const { scope: parent } = await snapshot.materializeScope({
    address: team,
    declaration: 'team:$t',
    name: team,
    parentId: null,
    provenance,
  });
  await snapshot.materializeScope({
    address: 'project:one',
    declaration: 'project:$p',
    name: 'Project',
    parentId: parent.id,
    provenance,
  });
  for (let i = 0; i < 5; i++)
    await kb.upsertPage({
      scope: 'project:one',
      path: `ticket-${i}`,
      name: `Ticket ${i}`,
      schema: 'records',
      type: 'entry',
    });
  const pages = vi.spyOn(snapshot, 'getPage');
  const result = await kb.resolvePagePolicy({
    snapshot,
    principals: [team],
    read: { ...read, addresses: ['project:one'] },
  });
  expect(result.visiblePageIds).toHaveLength(5);
  expect(pages.mock.calls.filter(([arg]) => arg.id === parent.id)).toHaveLength(1);
});
