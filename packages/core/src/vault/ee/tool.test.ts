import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { Mastra } from '../../mastra';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { Vault } from './index';

it('uses Mastra storage and trusted identity for tool requests and honors revocation', async () => {
  const server = createServer((req, res) => {
    res.writeHead(req.headers.authorization === 'Bearer private' ? 200 : 401);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing address');
    const transport = globalThis.fetch;
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) =>
      transport(`http://127.0.0.1:${addr.port}/`, init),
    );
    vi.stubEnv('MASTRA_VAULT_KEY', 'k'.repeat(32));
    const storage = new InMemoryStore();
    await storage.init();
    const vault = new Vault({
      toolScope: { projectId: 'project', environmentId: 'prod' },
      sources: [{ id: 'provider', resolve: async () => ({ headers: { authorization: 'Bearer private' } }) }],
      onAudit: () => {},
    });
    const mastra = new Mastra({ storage, vault });
    const owner = { orgId: 'org', userId: 'alice' };
    const grant = await vault.grants.create({
      ...owner,
      label: 'test',
      hosts: ['api.example.com'],
      credential: { type: 'source', source: 'provider', params: {} },
    });
    expect(await vault.grants.list(owner)).toMatchObject([{ id: grant.id, environmentId: 'prod' }]);
    const tool = createTool({
      id: 'lookup',
      description: 'Look up a record',
      execute: async (_, ctx) => (ctx?.vault ? (await ctx.vault.fetch('https://api.example.com/')).status : 0),
    });
    const requestContext = new RequestContext();
    const run = () => tool.execute!({}, { mastra, requestContext });
    requestContext.set('organizationId', 'org');
    requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'alice' });
    expect(await run()).toBe(0);
    requestContext.set('mastra__user', { organizationId: 'other' });
    expect(await run()).toBe(403);
    requestContext.set('mastra__user', { organizationId: 'org' });
    expect(await run()).toBe(200);
    requestContext.set('mastra__user', { organizationId: 'org', kind: 'agent', agentId: 'worker' });
    expect(await run()).toBe(403);
    requestContext.set('mastra__user', {
      organizationId: 'org',
      kind: 'agent',
      agentId: 'worker',
      actingFor: { id: 'alice' },
    });
    expect(await run()).toBe(200);
    await vault.grants.revoke({ ...owner, grantId: grant.id });
    expect(await run()).toBe(403);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server.close();
  }
});
