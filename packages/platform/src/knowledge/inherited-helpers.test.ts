import { createServer } from 'node:http';
import { InMemoryStore, KnowledgeStorage } from '@mastra/core/storage';
import { afterEach, describe, expect, it } from 'vitest';

import { PlatformKnowledge } from './index';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

const dates = (_key: string, value: unknown) =>
  value && typeof value === 'object' && '__knowledgeDate' in value
    ? new Date((value as { __knowledgeDate: string }).__knowledgeDate)
    : value;
function encode(value: unknown): string {
  return JSON.stringify(value, function (key, item: unknown) {
    const original: unknown = key ? (this as Record<string, unknown>)[key] : item;
    return original instanceof Date ? { __knowledgeDate: original.toISOString() } : item;
  });
}

/** A Knowledge service over an in-memory store, recording each operation it serves. */
async function service() {
  const store = (await new InMemoryStore().getStore('knowledge')) as KnowledgeStorage;
  await store.init();
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', async () => {
      const operation = req.url!.split('/operations/')[1]!;
      calls.push(operation);
      if (operation === 'getPageWithRecord') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Knowledge operation not found' }));
        return;
      }
      const { input } = JSON.parse(body || '{}', dates) as { input?: unknown };
      const [target, method] = operation.startsWith('sequences.')
        ? [store.sequences!, operation.slice('sequences.'.length)]
        : [store, operation];
      const result =
        operation === 'getScopeDeclarations'
          ? { 'org:$orgId': { access: [{ principal: 'self', role: 'editor' }] } }
          : await (target as unknown as Record<string, (input: unknown) => Promise<unknown>>)[method]!.call(
              target,
              input,
            );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(encode({ result }));
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  return { store, calls, apiUrl: `http://127.0.0.1:${address.port}` };
}

async function setup() {
  const served = await service();
  const knowledge = new PlatformKnowledge({
    apiUrl: served.apiUrl,
    instanceId: 'instance',
    accessToken: 'token',
    tools: { write: true },
  });
  const tools = knowledge.createTools({ principals: ['org:acme'] });
  const page = (input: Record<string, unknown>) =>
    tools.knowledge_page!.execute!(input as never, {} as never) as Promise<any>;
  const readme = await page({ op: 'write', scope: 'org:acme', key: 'readme', name: 'Readme', body: 'Seed.' });
  return { ...served, knowledge, page, readme };
}

describe('knowledge_page writes through PlatformKnowledge', () => {
  it.each([
    ['a link that resolves', { name: 'Trip A', body: 'See [[org:acme#readme]].' }],
    ['a bare link that resolves to nothing', { name: 'Trip B', body: 'Stay in [[place:org:lisbon-pt]].' }],
    [
      'a keyed page with a link that resolves to nothing',
      { name: 'Trip D', key: 'trip-d', body: 'Stay in [[place:org:lisbon-pt#old-town]].' },
    ],
    ['a nested path with no links', { name: 'Readme/Notes', body: 'Plain.' }],
  ])('writes a page with %s and keeps its body as written', async (_label, input) => {
    const { store, page } = await setup();
    const written = await page({ op: 'write', scope: 'org:acme', ...input });
    expect(written.page?.id).toBeTypeOf('string');
    const stored = await store.getPage({ id: written.page.id, read: 'all' });
    expect(stored?.body).toBe(input.body);
  });

  it('resolves a link written before the keyed page it names', async () => {
    const { store, page } = await setup();
    const linker = await page({ op: 'write', scope: 'org:acme', name: 'Linker', body: 'Later: [[org:acme#trip-f]].' });
    const target = await page({ op: 'write', scope: 'org:acme', name: 'Trip F', key: 'trip-f', body: 'Target.' });
    const counts = await store.countPageLinks({ pageIds: [linker.page.id, target.page.id], read: 'all' });
    expect(counts[linker.page.id]).toEqual({ in: 0, out: 1 });
    expect(counts[target.page.id]).toEqual({ in: 1, out: 0 });
  });
});

describe('inherited storage helpers on PlatformKnowledge', () => {
  it('getPageParents reads each parent from the service', async () => {
    const { knowledge, readme, calls } = await setup();
    const storage = await knowledge.getStorage();
    calls.length = 0;
    const parents = await storage.getPageParents({ parentId: readme.page.id, read: 'all' });
    expect(parents.map(parent => [parent.name, !!parent.isScope])).toEqual([
      ['Readme', false],
      [expect.any(String), true],
    ]);
    expect(calls).toEqual(['getPage', 'getPageWithRecord', 'getPage', 'getPageWithRecord']);
  });

  it('lockSubtree lists children from the service', async () => {
    const { knowledge, readme, page, calls } = await setup();
    await page({ op: 'write', scope: 'org:acme', name: 'readme/Notes', body: 'Plain.' });
    const storage = await knowledge.getStorage();
    calls.length = 0;
    await expect(storage.lockSubtree(readme.page.id)).resolves.toHaveLength(1);
    expect(calls).toEqual(['listChildPages', 'listChildPages']);
  });

  it('reaches the service from any inherited helper that calls a forwarded operation on this', async () => {
    const { knowledge, readme, calls } = await setup();
    const storage = await knowledge.getStorage();
    // A helper the client has never heard of, as a future Core release could add one.
    const proto = KnowledgeStorage.prototype as unknown as Record<string, unknown>;
    proto.pageNameForTest = async function (this: KnowledgeStorage, id: string) {
      return (await this.getPage({ id, read: 'all' }))?.name;
    };
    try {
      calls.length = 0;
      const helper = (storage as unknown as { pageNameForTest(id: string): Promise<string | undefined> })
        .pageNameForTest;
      await expect(helper.call(storage, readme.page.id)).resolves.toBe('Readme');
      expect(calls).toEqual(['getPage', 'getPageWithRecord']);
    } finally {
      delete proto.pageNameForTest;
    }
  });

  it('keeps methods working when taken off the store', async () => {
    const { knowledge, readme, calls } = await setup();
    const storage = await knowledge.getStorage();
    const { getPage, getPageParents, listItemLinksTo, getSchemas, listPageActivity } = storage;
    calls.length = 0;
    expect((await getPage({ id: readme.page.id, read: 'all' }))?.name).toBe('Readme');
    expect(await getPageParents({ parentId: readme.page.id, read: 'all' })).toHaveLength(2);
    await expect(getSchemas()).resolves.toEqual(expect.any(Object));
    await expect(listPageActivity({ read: 'all', limit: 1 } as never)).resolves.toBeDefined();
    await expect(listItemLinksTo({ pageId: readme.page.id, read: 'all' } as never)).resolves.toBeDefined();
    expect(calls).toEqual([
      'getPage',
      'getPageWithRecord',
      'getPage',
      'getPageWithRecord',
      'getPage',
      'getPageWithRecord',
      'getSchemas',
      'listPageActivity',
      'listItemLinksTo',
    ]);
  });
});
