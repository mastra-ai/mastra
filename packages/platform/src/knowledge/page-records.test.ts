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

it('sends only public page facts to guarded writes and leaves facts unchanged on move', async () => {
  const { store, calls } = await service();
  expect(await store.createPage({ ...create, record })).toEqual(summary);
  await store.updatePage({ ...update, record });
  await store.movePage({ ...move, record });
  await store.createPage(create);
  await store.updatePage(update);
  await store.movePage(move);
  expect(calls).toEqual([
    { operation: 'createPageWithRecord', input: { ...create, ...facts }, protocol: undefined },
    { operation: 'updatePageWithRecord', input: { ...update, ...facts }, protocol: undefined },
    { operation: 'movePageWithRecord', input: move, protocol: undefined },
    { operation: 'createPage', input: create, protocol: undefined },
    { operation: 'updatePage', input: update, protocol: undefined },
    { operation: 'movePage', input: move, protocol: undefined },
  ]);
});
it.each([
  { status: 403, body: { name: 'KnowledgeUnsupportedCapabilityError', detail: 'Unavailable' } },
  { status: 404, body: { detail: 'Knowledge operation not found' } },
])('requires support on the write itself without falling back: %j', async failure => {
  const { store, calls } = await service({ body: { result: { pages: [] } } }, failure);
  await store.listPages({ read: 'all' });
  await expect(store.updatePage({ ...update, record })).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  expect(calls.map(c => c.operation)).toEqual(['listPages', 'updatePageWithRecord']);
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
it('hydrates path and id hits with the server pin under the same read scope', async () => {
  const detail = { body: { result: { ...summary, ...record } } };
  const { store, calls } = await service({}, detail, {}, detail);
  const read = { addresses: ['org:acme'], prefixes: [], children: [] };
  const input = { id: 'p', read };
  expect(await store.getPageByPath({ scopeId: 'org', path: ['ticket'], read })).toEqual(detail.body.result);
  expect(await store.getPage(input)).toEqual(detail.body.result);
  expect(calls.filter(c => c.operation === 'getPageWithRecord')).toEqual(
    Array(2).fill({ operation: 'getPageWithRecord', input, protocol: undefined }),
  );
});
it.each([{ id: 'other', version: 3 }, { id: 'p', version: 4 }, null])(
  'refuses a mismatched detail row %j',
  async result => {
    const { store } = await service({}, { body: { result } });
    await expect(store.getPage({ id: 'p', read: 'all' })).rejects.toBeInstanceOf(KnowledgeConflictError);
  },
);
const unknownOperation = { status: 404, body: { detail: 'Knowledge operation not found' } };
it('never retries a missing typed operation as an ordinary write', async () => {
  const { store, calls } = await service(unknownOperation, unknownOperation, unknownOperation);
  for (const write of [
    () => store.createPage({ ...create, record }),
    () => store.updatePage({ ...update, record }),
    () => store.movePage({ ...move, record }),
  ]) {
    await expect(write()).rejects.toThrow(new KnowledgeUnsupportedCapabilityError('pageRecordsV1'));
  }
  expect(calls.map(c => c.operation)).toEqual(['createPageWithRecord', 'updatePageWithRecord', 'movePageWithRecord']);
});
const writeRequired = { status: 403, body: { detail: 'Missing permission: knowledge:write' } };
it.each([unknownOperation, writeRequired])(
  'keeps ordinary id and path summaries when older services reject detail with $status',
  async refusal => {
    const { store, calls } = await service({}, refusal, {}, refusal);
    expect(await store.getPage({ id: 'p', read: 'all' })).toEqual(summary);
    expect(await store.getPageByPath({ scopeId: 'org', path: ['ticket'], read: 'all' })).toEqual(summary);
    expect(calls.map(c => c.operation)).toEqual(['getPage', 'getPageWithRecord', 'getPageByPath', 'getPageWithRecord']);
  },
);
it.each([
  [404, 'Page not found'],
  [403, 'Unavailable'],
  [403, 'Missing permission: org:read'],
  [401, 'Missing permission: knowledge:write'],
  [500, 'Knowledge operation not found'],
] as const)('propagates detail failure %i: %s', async (status, detail) => {
  const { store } = await service({}, { status, body: { detail } });
  await expect(store.getPage({ id: 'p', read: 'all' })).rejects.toMatchObject({ status, message: detail });
});
it('preserves the invalid field and version conflict from guarded writes', async () => {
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

it('keeps date-shaped JSON literal in guarded page properties but revives page dates', async () => {
  const tag = { __knowledgeDate: '2025-01-01' };
  const properties = { nested: [tag], occurredAt: tag };
  const body = { result: { ...summary, properties, createdAt: tag } };
  const { store, calls } = await service({ body }, {}, { body });
  const saved = await store.createPage({ ...create, record: { ...record, properties } });
  const found = await store.getPage({ id: summary.id, read: 'all' });
  expect(calls[0]?.input).toEqual({ ...create, ...facts, properties });
  for (const page of [saved, found]) {
    expect(page?.createdAt).toEqual(new Date(tag.__knowledgeDate));
    expect(page?.properties).toEqual(properties);
  }
});
