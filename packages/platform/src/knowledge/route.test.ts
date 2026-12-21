import { createServer } from 'node:http';
import { Mastra } from '@mastra/core/mastra';
import {
  InMemoryStore,
  KnowledgeConflictError,
  KnowledgeNotFoundError,
  KnowledgeUnsupportedCapabilityError,
} from '@mastra/core/storage';
import type { KnowledgeStorage } from '@mastra/core/storage';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { MastraProject } from '../mastra-platform';
import { PlatformKnowledge } from './index';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

it('uses the project-scoped operation route with bearer auth', async () => {
  let recordProtocol: string | string[] | undefined;
  const requests: { url?: string; authorization?: string; declarations?: string | string[]; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    recordProtocol = req.headers['x-mastra-knowledge-page-records'];
    requests.push({
      url: req.url,
      authorization: req.headers.authorization,
      declarations: req.headers['x-mastra-knowledge-store-declarations'],
      body,
    });
    res.setHeader('content-type', 'application/json');
    // The instance description the project check reads, then the operation's answer.
    if (req.method === 'GET') return res.end(JSON.stringify({ id: 'instance two', projectId: 'project/one' }));
    res.end(JSON.stringify({ result: { pages: [] } }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const knowledge = new PlatformKnowledge({
    apiUrl: `http://127.0.0.1:${address.port}`,
    projectId: 'project/one',
    instanceId: 'instance two',
    accessToken: 'token',
  });
  const store = await knowledge.getStorage();
  expect(store.getCapabilities().pageRecordsV1).toBe(true);
  expect(await store.listPages({ read: 'all' })).toEqual({ pages: [] });
  expect(recordProtocol).toBeUndefined();
  expect(store.getCapabilities().pageRecordsV1).toBe(true);
  expect(requests).toEqual([
    { url: '/v1/knowledge/instance%20two', authorization: 'Bearer token', declarations: undefined, body: '' },
    {
      url: '/v1/knowledge/instance%20two/operations/listPages',
      authorization: 'Bearer token',
      // Tells the service this client reads the instance's declarations, so it doesn't widen reads.
      declarations: 'merged',
      body: JSON.stringify({ input: { read: 'all' } }),
    },
  ]);
  await store.listPages({ read: 'all' });
  expect(store.getCapabilities().pageRecordsV1).toBe(true);
  await store.listPages({ read: 'all' });
  expect(store.getCapabilities().pageRecordsV1).toBe(true);
});

it('calls an access token getter before every operation', async () => {
  const auth: (string | null)[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    auth.push(new Headers(init?.headers).get('authorization'));
    return new Response(JSON.stringify({ result: { pages: [] } }));
  });
  let minted = 0;
  const store = (await new PlatformKnowledge({
    apiUrl: 'http://localhost',
    instanceId: 'kn_1',
    accessToken: async () => `tok_${++minted}`,
  }).getStorage())!;
  try {
    await store.listPages({ read: 'all' });
    await store.listPages({ read: 'all' });
    expect(auth).toEqual(['Bearer tok_1', 'Bearer tok_2']);
  } finally {
    vi.restoreAllMocks();
  }
});

it('asks the hosted store for the scope declarations its instance supplies', async () => {
  const urls: string[] = [];
  const declarations = { 'linear:$account:$connection': { access: [{ principal: 'imports:all', role: 'viewer' }] } };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    urls.push(String(input));
    return new Response(JSON.stringify({ result: declarations }));
  });
  const store = (await new PlatformKnowledge({
    apiUrl: 'http://localhost',
    instanceId: 'kn_1',
    accessToken: 'token',
  }).getStorage())!;
  try {
    expect(await store.getScopeDeclarations()).toEqual(declarations);
    expect(urls).toEqual(['http://localhost/v1/knowledge/kn_1/operations/getScopeDeclarations']);
  } finally {
    vi.restoreAllMocks();
  }
});

it.each([{}, { result: null }, { result: ['linear:$account:$connection'] }])(
  'rejects a hosted answer without a declaration record: %j',
  async body => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(body)));
    const store = (await new PlatformKnowledge({
      apiUrl: 'http://localhost',
      instanceId: 'kn_1',
      accessToken: 'token',
    }).getStorage())!;
    try {
      await expect(store.getScopeDeclarations()).rejects.toThrow(/without a declaration record/);
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it('allows the project to be derived from the instance and credential', () => {
  expect(
    () => new PlatformKnowledge({ apiUrl: 'http://localhost', instanceId: 'instance', accessToken: 'token' }),
  ).not.toThrow();
});

it('defaults to the hosted Knowledge API and accepts an env or explicit URL override', async () => {
  const urls: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    urls.push(String(input));
    return new Response(JSON.stringify({ result: { pages: [] } }), { headers: { 'content-type': 'application/json' } });
  });
  const previousUrl = process.env.MASTRA_KNOWLEDGE_API_URL;
  const previousServiceUrl = process.env.MASTRA_KNOWLEDGE_SERVICE_URL;
  try {
    delete process.env.MASTRA_KNOWLEDGE_API_URL;
    delete process.env.MASTRA_KNOWLEDGE_SERVICE_URL;
    const options = { instanceId: 'kn_1', accessToken: 'token' };
    await (await new PlatformKnowledge(options).getStorage()).listPages({ read: 'all' });
    process.env.MASTRA_KNOWLEDGE_SERVICE_URL = 'http://injected.local/';
    await (await new PlatformKnowledge(options).getStorage()).listPages({ read: 'all' });
    process.env.MASTRA_KNOWLEDGE_API_URL = 'http://localhost:3062/';
    await (await new PlatformKnowledge(options).getStorage()).listPages({ read: 'all' });
    await (
      await new PlatformKnowledge({ ...options, apiUrl: 'http://localhost:8080/' }).getStorage()
    ).listPages({ read: 'all' });
  } finally {
    if (previousUrl === undefined) delete process.env.MASTRA_KNOWLEDGE_API_URL;
    else process.env.MASTRA_KNOWLEDGE_API_URL = previousUrl;
    if (previousServiceUrl === undefined) delete process.env.MASTRA_KNOWLEDGE_SERVICE_URL;
    else process.env.MASTRA_KNOWLEDGE_SERVICE_URL = previousServiceUrl;
    fetchSpy.mockRestore();
  }
  expect(urls).toEqual([
    'https://knowledge-api.mastra.ai/v1/knowledge/kn_1/operations/listPages',
    'https://knowledge-api.mastra.ai/v1/knowledge/kn_1/operations/listPages',
    'http://localhost:3062/v1/knowledge/kn_1/operations/listPages',
    'http://localhost:8080/v1/knowledge/kn_1/operations/listPages',
  ]);
});

it('forwards the page-link and child-scope operations instead of rejecting them locally', async () => {
  const operations: { operation: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    operations.push({ operation: req.url!.split('/').pop()!, body });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ result: [] }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const store = await new PlatformKnowledge({
    apiUrl: `http://127.0.0.1:${address.port}`,
    instanceId: 'instance',
    accessToken: 'token',
  }).getStorage();
  await store.countChildScopes({ parentIds: ['a'], read: 'all' });
  await store.countPageLinks({ pageIds: ['a'], read: 'all' });
  await store.listPageLinks({ pageIds: ['a'], read: 'all' });
  await store.replacePageBodyLinks({ pageId: 'a', links: [] });
  await store.listPageBodyLinkSources({ refs: ['b'], toPageIds: ['a'] });
  expect(operations).toEqual([
    { operation: 'countChildScopes', body: JSON.stringify({ input: { parentIds: ['a'], read: 'all' } }) },
    { operation: 'countPageLinks', body: JSON.stringify({ input: { pageIds: ['a'], read: 'all' } }) },
    { operation: 'listPageLinks', body: JSON.stringify({ input: { pageIds: ['a'], read: 'all' } }) },
    { operation: 'replacePageBodyLinks', body: JSON.stringify({ input: { pageId: 'a', links: [] } }) },
    { operation: 'listPageBodyLinkSources', body: JSON.stringify({ input: { refs: ['b'], toPageIds: ['a'] } }) },
  ]);
});

it('rejects scope declaration renames locally because the rename check cannot cross the wire', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    const knowledge = new PlatformKnowledge({
      apiUrl: 'http://localhost',
      instanceId: 'instance',
      accessToken: 'token',
    });
    const store = await knowledge.getStorage();
    const check = vi.fn();
    await expect(store.renameScopeDeclaration({ from: 'a', to: 'b', check })).rejects.toBeInstanceOf(
      KnowledgeUnsupportedCapabilityError,
    );
    expect(check).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it('keeps page and listing pins apart on the same page through the hosted operation route', async () => {
  // A stand-in for the Knowledge service: each operation runs on a real in-memory store.
  const backing = (await new InMemoryStore().getStore('knowledge')) as KnowledgeStorage;
  const revive = (_key: string, value: unknown) =>
    value && typeof value === 'object' && '__knowledgeDate' in value
      ? new Date((value as { __knowledgeDate: string }).__knowledgeDate)
      : value;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const operation = req.url!.split('/').pop()!;
    const { input } = JSON.parse(body, revive) as { input: unknown };
    const result = await (backing as unknown as Record<string, (input: unknown) => Promise<unknown>>)[operation]!(
      input,
    );
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ result: result ?? null }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const store = await new PlatformKnowledge({
    apiUrl: `http://127.0.0.1:${address.port}`,
    instanceId: 'instance',
    accessToken: 'token',
  }).getStorage();

  // knowledge_pin refuses `kind: 'list'` before writing unless the store says it keeps pin kinds.
  expect(store.getCapabilities().supportsPinKinds).toBe(true);

  const provenance = { author: 'host' };
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  const page = await store.createPage({
    parentId: scope.id,
    key: 'handbook',
    name: 'Handbook',
    body: 'Hi.',
    provenance,
  });
  await store.addPinAudience({ pageId: page.id, audience: ['org:acme'], createdBy: 'agent' });
  await store.addPinAudience({ pageId: page.id, kind: 'list', depth: 2, audience: ['org:acme'], createdBy: 'agent' });

  const pins = async (kind?: 'page' | 'list') =>
    (await store.listPins({ audience: 'all', read: 'all', kind })).pins.map(pin => ({
      kind: pin.kind,
      depth: pin.depth,
    }));
  expect(await pins('page')).toEqual([{ kind: 'page', depth: undefined }]);
  expect(await pins('list')).toEqual([{ kind: 'list', depth: 2 }]);

  await store.removePinAudience({ pageId: page.id, kind: 'list', audience: ['org:acme'], removedBy: 'agent' });
  expect(await pins()).toEqual([{ kind: 'page', depth: undefined }]);
});

it("authenticates with the deploy's Knowledge-only token before the general Platform token", async () => {
  const authorizations: (string | null)[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    authorizations.push(new Headers(init?.headers).get('authorization'));
    return new Response(JSON.stringify({ result: { pages: [] } }), { headers: { 'content-type': 'application/json' } });
  });
  const keys = ['MASTRA_KNOWLEDGE_ACCESS_TOKEN', 'MASTRA_PLATFORM_ACCESS_TOKEN', 'MASTRA_PLATFORM_SECRET_KEY'] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    expect(() => new PlatformKnowledge({ instanceId: 'kn_1', accessToken: '' })).toThrow(
      'PlatformKnowledge requires a Knowledge token or Platform access token, and a Knowledge instance ID',
    );
    const list = async (options = {}) =>
      (await new PlatformKnowledge({ instanceId: 'kn_1', ...options }).getStorage()).listPages({ read: 'all' });
    // Only the Knowledge token is set.
    process.env.MASTRA_KNOWLEDGE_ACCESS_TOKEN = 'knowledge-token';
    await list();
    // Both are set; the narrower one is used.
    process.env.MASTRA_PLATFORM_ACCESS_TOKEN = 'platform-token';
    await list();
    // An explicit token still wins.
    await list({ accessToken: 'explicit' });
    // An empty Knowledge token (e.g. `MASTRA_KNOWLEDGE_ACCESS_TOKEN=` in a .env file) counts as unset.
    process.env.MASTRA_KNOWLEDGE_ACCESS_TOKEN = ' ';
    await list();
    delete process.env.MASTRA_KNOWLEDGE_ACCESS_TOKEN;
    await list();
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fetchSpy.mockRestore();
  }
  expect(authorizations).toEqual([
    'Bearer knowledge-token',
    'Bearer knowledge-token',
    'Bearer explicit',
    'Bearer platform-token',
    'Bearer platform-token',
  ]);
});

it('names the env var when no Knowledge instance ID is given', () => {
  vi.stubEnv('MASTRA_KNOWLEDGE_INSTANCE_ID', '');
  onTestFinished(() => vi.unstubAllEnvs());
  expect(() => new PlatformKnowledge({ apiUrl: 'http://localhost', accessToken: 'token' })).toThrow(
    'PlatformKnowledge requires a Knowledge instance ID: set MASTRA_KNOWLEDGE_INSTANCE_ID or pass instanceId',
  );
});

it('takes the instance ID from MASTRA_KNOWLEDGE_INSTANCE_ID and registers under the same id on every boot', () => {
  vi.stubEnv('MASTRA_KNOWLEDGE_INSTANCE_ID', 'kn_env');
  onTestFinished(() => vi.unstubAllEnvs());
  const options = { apiUrl: 'http://localhost', accessToken: 'token' };
  expect(new PlatformKnowledge(options).id).toBe('platform-knowledge-kn_env');
  expect(new PlatformKnowledge({ ...options, id: 'team' }).id).toBe('team');
});

it('registers two default PlatformKnowledge instances side by side when their instance IDs differ', () => {
  const options = { apiUrl: 'http://localhost', accessToken: 'token' };
  const mastra = new Mastra({ logger: false });
  mastra.addKnowledge(new PlatformKnowledge({ ...options, instanceId: 'kn_a' }));
  mastra.addKnowledge(new PlatformKnowledge({ ...options, instanceId: 'kn_b' }));
  expect(Object.keys(mastra.listKnowledge())).toEqual(['platform-knowledge-kn_a', 'platform-knowledge-kn_b']);
  expect(() => mastra.addKnowledge(new PlatformKnowledge({ ...options, instanceId: 'kn_a' }))).toThrow(
    expect.objectContaining({ id: 'MASTRA_ADD_KNOWLEDGE_DUPLICATE_KEY' }),
  );
});

/**
 * A stand-in for the Knowledge service holding two instances in two projects. The one credential can
 * read both, the way a user who belongs to both projects can, so the service alone won't stop a
 * project's handle from reading the other project's instance.
 */
async function twoProjectService() {
  const owners: Record<string, string> = { kn_a: 'proj_a', kn_b: 'proj_b' };
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req);
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer shared') {
      res.statusCode = 401;
      return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    const [, , , instanceId, , operation] = req.url!.split('/');
    const owner = owners[instanceId!];
    if (!owner) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    if (req.method === 'GET') return res.end(JSON.stringify({ id: instanceId, projectId: owner }));
    res.end(JSON.stringify({ result: { pages: [{ id: `${instanceId}_page`, operation }] } }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  return { apiUrl: `http://127.0.0.1:${address.port}`, requests };
}

it("refuses another project's instance before reading any of its content", async () => {
  const service = await twoProjectService();
  const projectA = new MastraProject({ accessToken: 'shared', projectId: 'proj_a', apiUrl: 'http://127.0.0.1:1' });

  const foreign = await projectA.getKnowledge({ instanceId: 'kn_b', apiUrl: service.apiUrl }).getStorage();
  await expect(foreign.listPages({ read: 'all' })).rejects.toThrow('kn_b does not belong to project proj_a');
  await expect(foreign.searchPages({ query: 'refund', read: 'all' })).rejects.toThrow(/does not belong/);
  expect(service.requests.filter(request => request.includes('/operations/'))).toEqual([]);

  const own = await projectA.getKnowledge({ instanceId: 'kn_a', apiUrl: service.apiUrl }).getStorage();
  expect(await own.listPages({ read: 'all' })).toEqual({ pages: [{ id: 'kn_a_page', operation: 'listPages' }] });
  await own.listPages({ read: 'all' });
  // The instance is checked once per handle, then each operation goes straight to the service.
  expect(service.requests.filter(request => request.includes('kn_a'))).toEqual([
    'GET /v1/knowledge/kn_a',
    'POST /v1/knowledge/kn_a/operations/listPages',
    'POST /v1/knowledge/kn_a/operations/listPages',
  ]);
});

it('checks the instance again after a failed check instead of reading unchecked', async () => {
  let describes = 0;
  const operations: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === 'GET') {
      describes += 1;
      return describes === 1
        ? new Response('{"error":"unavailable"}', { status: 503 })
        : new Response(JSON.stringify({ id: 'kn_a', projectId: 'proj_a' }));
    }
    operations.push(url);
    return new Response(JSON.stringify({ result: { pages: [] } }));
  };
  const store = await new PlatformKnowledge({
    apiUrl: 'http://knowledge.test',
    instanceId: 'kn_a',
    projectId: 'proj_a',
    accessToken: 'shared',
    fetch: fetcher,
  }).getStorage();

  await expect(store.listPages({ read: 'all' })).rejects.toThrow(
    'Checking Knowledge instance kn_a failed (503): unavailable',
  );
  expect(operations).toEqual([]);
  expect(await store.listPages({ read: 'all' })).toEqual({ pages: [] });
  expect(describes).toBe(2);
  expect(operations).toEqual(['http://knowledge.test/v1/knowledge/kn_a/operations/listPages']);
});

it("sends every Knowledge request through the project's configured fetch", async () => {
  const service = await twoProjectService();
  const realFetch = globalThis.fetch;
  const globalFetch = vi.spyOn(globalThis, 'fetch');
  onTestFinished(() => globalFetch.mockRestore());
  const seen: string[] = [];
  const recorder: typeof fetch = (input, init) => {
    seen.push(`${init?.method} ${new URL(String(input)).pathname}`);
    return realFetch(input, init);
  };
  const project = new MastraProject({
    accessToken: 'shared',
    projectId: 'proj_a',
    apiUrl: 'http://127.0.0.1:1',
    fetch: recorder,
  });
  const store = await project.getKnowledge({ instanceId: 'kn_a', apiUrl: service.apiUrl }).getStorage();
  await store.listPages({ read: 'all' });
  await store.searchPages({ query: 'refund', read: 'all' });
  await store.getScopeDeclarations().catch(() => undefined);

  expect(seen).toEqual([
    'GET /v1/knowledge/kn_a',
    'POST /v1/knowledge/kn_a/operations/listPages',
    'POST /v1/knowledge/kn_a/operations/searchPages',
    'POST /v1/knowledge/kn_a/operations/getScopeDeclarations',
  ]);
  // Nothing went around the configured fetch: the global one was never called, and the service saw
  // exactly the requests the recorder did.
  expect(globalFetch).not.toHaveBeenCalled();
  expect(service.requests).toEqual(seen);
});

it.each(['describe', 'operation'] as const)('does not follow a redirect on the %s request', async step => {
  const elsewhere: string[] = [];
  const target = createServer((req, res) => {
    elsewhere.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
    res.end('{}');
  });
  servers.push(target);
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve));
  const targetAddress = target.address();
  if (!targetAddress || typeof targetAddress === 'string') throw new Error('Expected a TCP port');
  const server = createServer((req, res) => {
    const redirect = step === 'describe' ? req.method === 'GET' : req.method === 'POST';
    if (redirect) {
      res.writeHead(307, { location: `http://127.0.0.1:${targetAddress.port}/v1/knowledge/kn_b${req.url}` });
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'kn_a', projectId: 'proj_a' }));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');

  const store = await new PlatformKnowledge({
    apiUrl: `http://127.0.0.1:${address.port}`,
    instanceId: 'kn_a',
    projectId: 'proj_a',
    accessToken: 'shared',
  }).getStorage();
  await expect(store.listPages({ read: 'all' })).rejects.toThrow();
  expect(elsewhere).toEqual([]);
});
