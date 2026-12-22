import { createServer } from 'node:http';
import { KnowledgeConflictError, KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { expect, it, onTestFinished } from 'vitest';
import { PlatformKnowledge } from './index';

const facts = { schema: 'tickets', type: 'ticket', properties: { done: false } };
const record = {
  ...facts,
  schemaBinding: {
    name: 'tickets',
    version: 1 as const,
    revision: 'private',
    fingerprint: 'abc',
    typeId: 'ticket',
    strict: true,
  },
};
const provenance = { author: 'host' };
const create = { parentId: 'root', name: 'Ticket', provenance };
const update = { id: 'p', expectedVersion: 3, body: 'Hi', provenance };
const move = { id: 'p', expectedVersion: 3, parentId: 'dest', provenance };
const summary = { id: 'p', version: 3 };
const header = 'x-mastra-knowledge-page-records';
async function service(...responses: { status?: number; body?: unknown }[]) {
  const calls: { operation: string; input: unknown; protocol: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    calls.push({
      operation: req.url!.split('/operations/')[1]!,
      input: JSON.parse(data).input,
      protocol: req.headers[header],
    });
    const { status = 200, body = { result: summary } } = responses.shift() ?? {};
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const store = await new PlatformKnowledge({
    apiUrl: `http://127.0.0.1:${address.port}`,
    instanceId: 'test',
    accessToken: 'test',
  }).getStorage();
  return { store, calls };
}
type Store = Awaited<ReturnType<typeof service>>['store'];

it('sends scalar filters unchanged and rejects values JSON would silently convert to null', async () => {
  const { store, calls } = await service({ body: { result: { pages: [] } } }, { body: { result: [] } });
  const properties = { status: 'open', threadId: 't1', active: false, count: 0, due: null };
  await store.listPages({ read: 'all', properties });
  await store.searchPages({ read: 'all', properties, query: '' });
  expect(calls.map(call => call.input)).toEqual([
    { read: 'all', properties },
    { read: 'all', properties, query: '' },
  ]);
  await expect(store.listPages({ read: 'all', properties: { count: NaN } })).rejects.toThrow(RangeError);
  expect(calls).toHaveLength(2);
});

it('sends public facts in record on ordinary page operations', async () => {
  const { store, calls } = await service();
  expect(await store.createPage({ ...create, record })).toEqual(summary);
  await store.updatePage({ ...update, record });
  await store.movePage({ ...move, record });
  await store.createPage(create);
  await store.updatePage(update);
  await store.movePage(move);
  expect(calls).toEqual([
    { operation: 'createPage', input: { ...create, record: facts }, protocol: undefined },
    { operation: 'updatePage', input: { ...update, record: facts }, protocol: undefined },
    { operation: 'movePage', input: { ...move, record: facts }, protocol: undefined },
    { operation: 'createPage', input: create, protocol: undefined },
    { operation: 'updatePage', input: update, protocol: undefined },
    { operation: 'movePage', input: move, protocol: undefined },
  ]);
});
it('rejects strict creation without sending a record', async () => {
  const { store, calls } = await service();
  await expect(store.createPage({ ...create, record: { requireStrictPages: true } })).rejects.toBeInstanceOf(
    KnowledgeUnsupportedCapabilityError,
  );
  expect(calls).toEqual([]);
});
it.each([record, { requireStrictPages: true }])('refuses sequence pages with record %j', async pageRecord => {
  const { store, calls } = await service();
  await expect(
    store.createSequencePage({ page: { ...create, record: pageRecord }, sequence: {} }),
  ).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  expect(calls).toEqual([]);
});
it('returns complete pages in one scoped lookup by path or id', async () => {
  const page = { ...summary, ...record };
  const response = { body: { result: page } };
  const { store, calls } = await service(response, response);
  const read = { addresses: ['org:acme'], prefixes: [], children: [] };
  const path = { scopeId: 'org', path: ['ticket'], read };
  const id = { id: 'p', read };
  expect(await store.getPageByPath(path)).toEqual(page);
  expect(await store.getPage(id)).toEqual(page);
  expect(calls).toEqual([
    { operation: 'getPageByPath', input: path, protocol: undefined },
    { operation: 'getPage', input: id, protocol: undefined },
  ]);
});
it.each([403, 404])('propagates read failures without retrying: %i', async status => {
  const { store, calls } = await service({ status, body: { detail: 'Denied' } });
  await expect(store.getPage({ id: 'p', read: 'all' })).rejects.toMatchObject({ status });
  expect(calls).toHaveLength(1);
});
it('preserves the invalid field and version conflict from writes', async () => {
  const { store } = await service(
    { status: 400, body: { name: 'PageRecordInvalidError', field: 'properties.done', detail: 'Invalid value' } },
    { status: 409, body: { name: 'KnowledgeConflictError', detail: 'Changed' } },
  );
  await expect(store.updatePage({ ...update, record })).rejects.toMatchObject({
    name: 'PageRecordInvalidError',
    field: 'properties.done',
    status: 400,
  });
  await expect(store.movePage({ ...move, record })).rejects.toBeInstanceOf(KnowledgeConflictError);
});

it('keeps date-shaped JSON literal in page properties but revives page dates', async () => {
  const tag = { __knowledgeDate: '2025-01-01' };
  const properties = { nested: [tag, '2025-01-01T00:00:00.000Z'], occurredAt: tag };
  const body = { result: { ...summary, properties, createdAt: tag } };
  const { store, calls } = await service({ body }, { body });
  const saved = await store.createPage({
    ...create,
    record: { ...record, properties: { ...properties, nested: [tag, new Date('2025-01-01')] } },
  });
  const found = await store.getPage({ id: summary.id, read: 'all' });
  expect(calls[0]?.input).toEqual({ ...create, record: { ...facts, properties } });
  for (const page of [saved, found]) {
    expect(page?.createdAt).toEqual(new Date(tag.__knowledgeDate));
    expect(page?.properties).toEqual(properties);
  }
});

it('keeps properties literal across bulk page lookups and paginated lists', async () => {
  const tag = { __knowledgeDate: '2025-01-01' };
  const properties = { nested: [tag], updatedAt: tag };
  const pages = ['p', 'q'].map(id => ({ id, properties, updatedAt: tag }));
  const expected = pages.map(page => ({ ...page, updatedAt: new Date(tag.__knowledgeDate) }));
  const batch = { body: { result: pages } };
  const list = { body: { result: { pages, nextCursor: 'next' } } };
  const { store } = await service(batch, batch, list, list);
  expect(await store.getPages({ ids: ['p', 'q'], read: 'all' })).toEqual(expected);
  expect(await store.findPagesByName({ name: 'Ticket', read: 'all' })).toEqual(expected);
  const result = { pages: expected, nextCursor: 'next' };
  expect(await store.listPages({ read: 'all' })).toEqual(result);
  expect(await store.listChildPages({ parentId: 'root', read: 'all' })).toEqual(result);
});

const literal = {
  id: 'p',
  properties: { nested: [{ __knowledgeDate: '2025-01-01' }] },
  updatedAt: { __knowledgeDate: '2025-01-01' },
};
const revived = { ...literal, updatedAt: new Date('2025-01-01') };
const note = { id: 'n', pageId: 'p', createdAt: { __knowledgeDate: '2025-01-01' } };
it.each([
  {
    name: 'searchPages',
    result: [
      { type: 'page', page: literal },
      { type: 'note', note, page: literal },
    ],
    call: (store: Store) => store.searchPages({ query: 'ticket', read: 'all' }),
    expected: [
      { type: 'page', page: revived },
      { type: 'note', note: { ...note, createdAt: new Date('2025-01-01') }, page: revived },
    ],
  },
  {
    name: 'getScopesByAddress',
    result: [literal],
    call: (store: Store) => store.getScopesByAddress(['docs:a']),
    expected: [revived],
  },
  {
    name: 'listChildScopes',
    result: { pages: [literal], nextCursor: 'next' },
    call: (store: Store) => store.listChildScopes({ parentId: null }),
    expected: { pages: [revived], nextCursor: 'next' },
  },
  {
    name: 'mergePages',
    result: literal,
    call: (store: Store) => store.mergePages({ sourceId: 'q', sourceVersion: 1, targetId: 'p', provenance }),
    expected: revived,
  },
  {
    name: 'deletePage',
    result: literal,
    call: (store: Store) => store.deletePage({ id: 'p', expectedVersion: 3, deletedBy: 'host' }),
    expected: revived,
  },
  {
    name: 'materializeScope',
    result: { scope: literal, created: false },
    call: (store: Store) => store.materializeScope({ address: 'docs:a', declaration: 'docs', name: 'A', provenance }),
    expected: { scope: revived, created: false },
  },
])('keeps properties literal in $name results', async ({ result, call, expected }) => {
  const { store } = await service({ body: { result } });
  expect(await call(store)).toEqual(expected);
});

it('preserves nulls and literal properties in path batches', async () => {
  const tag = { __knowledgeDate: '2025-01-01' };
  const properties = { nested: [tag] };
  const { store } = await service({ body: { result: [null, { properties, createdAt: tag }] } });
  const lookups = ['missing', 'ticket'].map(key => ({ scopeId: 'scope', path: [key] }));
  expect(await store.getPagesAtPaths?.({ lookups, read: 'all' })).toEqual([
    null,
    { properties, createdAt: new Date(tag.__knowledgeDate) },
  ]);
});
