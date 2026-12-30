import { createServer } from 'node:http';
import type { KnowledgePropertySchema, KnowledgeScopeDeclarations } from '@mastra/core/knowledge';
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import type { KnowledgeStorage } from '@mastra/core/storage';
import { InMemoryStore, KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { expect, it, onTestFinished } from 'vitest';

import { PlatformKnowledge } from './index';

const scope = 'org:acme';
const propertySchemas = { records: { types: { ticket: { label: 'Ticket' }, sealed: { label: 'Sealed' } } } };
const sensitiveSchemas = {
  records: { types: { ticket: { label: 'Ticket' }, sealed: { label: 'Sealed', sensitive: true } } },
} as const satisfies Record<string, KnowledgePropertySchema>;
const open = { access: [{ principal: 'self', role: 'editor' }] } as const;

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

/** A hosted service holding an ordinary page, a ticket and a sealed record, optionally filtering pages. */
async function hosted(
  org: KnowledgeScopeDeclarations[string],
  filters: boolean,
  schemas: Record<string, KnowledgePropertySchema> = propertySchemas,
  clientSchemas: Record<string, KnowledgePropertySchema> = schemas,
) {
  const storage = new InMemoryStore();
  const store = (await storage.getStore('knowledge')) as KnowledgeStorage;
  const scopes = { ...knowledgeMemoryScopes(), 'org:$orgId': org };
  const host = new Knowledge({ storage, scopes: { ...scopes, 'org:$orgId': open }, propertySchemas: schemas });
  const { page: plain } = await host.upsertPage({ scope, path: 'plain', name: 'Plain', body: 'needle' });
  const typed = { scope, schema: 'records', body: 'needle' };
  const { page: ticket } = await host.upsertPage({ ...typed, path: 'ticket', name: 'Ticket', type: 'ticket' });
  const { page: sealed } = await host.upsertPage({ ...typed, path: 'sealed', name: 'Sealed', type: 'sealed' });

  const operations: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const operation = req.url!.split('/operations/')[1]!;
    operations.push(operation);
    const { input } = JSON.parse(body || '{}', dates) as { input?: unknown };
    const [target, method] = operation.startsWith('sequences.')
      ? [store.sequences!, operation.slice('sequences.'.length)]
      : [store, operation];
    const call = (target as unknown as Record<string, (input: unknown) => Promise<unknown>>)[method]!;
    const result =
      operation === 'getScopeDeclarations'
        ? scopes
        : operation === 'getSchemas'
          ? schemas
          : await call.call(target, input);
    if (filters) res.setHeader('x-mastra-knowledge-page-projections', '1');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(encode({ result }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const tools = new PlatformKnowledge({
    apiUrl: `http://127.0.0.1:${address.port}`,
    instanceId: 'instance',
    accessToken: 'token',
    propertySchemas: clientSchemas,
  }).createTools({ principals: [scope] });
  const call = async (name: string, input: unknown) =>
    JSON.stringify(await tools[name]!.execute!(input as never, {} as never));
  return { call, operations, plain, ticket, sealed };
}

it('serves scoped reads when the service cannot filter pages and no rules are declared', async () => {
  const { call, plain, ticket } = await hosted(open, false);
  const found = await call('knowledge_search', { query: 'needle' });
  expect(found).toContain(plain.id);
  expect(found).toContain(ticket.id);
  expect(await call('knowledge_list', { from: scope })).toContain('org:acme#ticket');
  expect(await call('knowledge_read', { page: ticket.id })).toContain('needle');
});

it.each([
  [
    'page-type rules are declared',
    { ...open, pageTypeAccess: { 'records:sealed': { inheritAccess: false, access: [] } } },
    propertySchemas,
    propertySchemas,
  ],
  ['discovery routes are declared', { ...open, discovery: 'routes' }, propertySchemas, propertySchemas],
  ['the config marks a type sensitive', open, sensitiveSchemas, sensitiveSchemas],
  ['only the service marks a type sensitive', open, sensitiveSchemas, {}],
] as const)('refuses every read before asking for pages when %s', async (_name, org, schemas, clientSchemas) => {
  const { call, operations, plain } = await hosted(org, false, schemas, clientSchemas);
  for (const [name, input] of [
    ['knowledge_search', { query: 'needle' }],
    ['knowledge_list', { from: scope }],
    ['knowledge_read', { page: plain.id }],
  ] as const) {
    await expect(call(name, input)).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  }
  expect(
    operations.filter(name => /^(listPages|searchPages|getPages?|getPageByPath|getPagesAtPaths)$/.test(name)),
  ).toEqual([]);
});

it('applies page-type rules through a service that filters pages', async () => {
  const org = { ...open, pageTypeAccess: { 'records:sealed': { inheritAccess: false, access: [] } } };
  const { call, plain, ticket, sealed } = await hosted(org, true);
  const found = await call('knowledge_search', { query: 'needle' });
  expect(found).toContain(plain.id);
  expect(found).toContain(ticket.id);
  expect(found).not.toContain(sealed.id);
  const listed = await call('knowledge_list', { from: scope });
  expect(listed).toContain('org:acme#ticket');
  expect(listed).not.toContain('sealed');
});

it('keeps sensitive pages from non-owners through a service that filters pages', async () => {
  const { call, plain, sealed } = await hosted(open, true, sensitiveSchemas);
  const found = await call('knowledge_search', { query: 'needle' });
  expect(found).toContain(plain.id);
  expect(found).not.toContain(sealed.id);
  await expect(call('knowledge_read', { page: sealed.id })).rejects.toThrow();
});
