import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge, KnowledgeUnsupportedCapabilityError } from '../index';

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
