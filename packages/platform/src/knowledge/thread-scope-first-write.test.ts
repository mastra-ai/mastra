import { createServer } from 'node:http';
import { knowledgeMemoryScopes } from '@mastra/core/knowledge';
import type { KnowledgeStorage } from '@mastra/core/storage';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, expect, it } from 'vitest';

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

/** A Knowledge service over an in-memory store that serves the Memory declarations as JSON, like Platform does. */
async function service() {
  const store = (await new InMemoryStore().getStore('knowledge')) as KnowledgeStorage;
  await store.init();
  const served = JSON.stringify({
    ...knowledgeMemoryScopes(),
    'org:$orgId': { access: [{ principal: 'self', role: 'editor' }] },
  });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', async () => {
      const operation = req.url!.split('/operations/')[1]!;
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
          ? JSON.parse(served)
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
  return { store, apiUrl: `http://127.0.0.1:${address.port}` };
}

it('PlatformKnowledge creates the served Memory thread and resource scopes on the first write into the thread, and the tenant at start', async () => {
  const { store, apiUrl } = await service();
  const knowledge = new PlatformKnowledge({
    apiUrl,
    instanceId: 'instance',
    accessToken: 'token',
    tools: { write: true },
  });
  const tools = knowledge.createTools({ principals: ['org:acme', 'resource:u-1', 'thread:t-1'] });
  const page = (input: Record<string, unknown>) =>
    tools.knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

  await page({ op: 'write', scope: 'org:acme', name: 'Holidays' });
  const addresses = async () =>
    (await store.getScopesByAddress(['org:acme', 'resource:u-1', 'thread:t-1'])).map(scope => scope.address).sort();
  expect(await addresses()).toEqual(['org:acme']);

  await page({ op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });
  expect(await addresses()).toEqual(['org:acme', 'resource:u-1', 'thread:t-1']);
  const [[org], [resource], [thread]] = await Promise.all(
    ['org:acme', 'resource:u-1', 'thread:t-1'].map(address => store.getScopesByAddress([address])),
  );
  expect(resource?.parentId).toBe(org!.id);
  expect(thread?.parentId).toBe(resource!.id);
});
