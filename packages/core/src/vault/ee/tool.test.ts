import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Mastra } from '../../mastra';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import type { VaultAuditRecord, VaultToolPrincipalResolver } from './index';
import { Vault } from './index';

let seen: IncomingHttpHeaders[];
let port: number;
let close: () => void;

beforeEach(async () => {
  seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(req.headers.authorization === 'Bearer private' ? 200 : 401);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing address');
  port = addr.port;
  close = () => server.close();
  const transport = globalThis.fetch;
  vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) =>
    transport(`http://127.0.0.1:${port}/`, init),
  );
  vi.stubEnv('MASTRA_VAULT_KEY', 'k'.repeat(32));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  close();
});

/** Mirrors an auth provider that carries the organization and agent delegation on the raw user. */
const principal: VaultToolPrincipalResolver = ({ user, authUser }) => {
  const raw = authUser as { organizationId?: string; agentId?: string; actingFor?: { id: string } } | undefined;
  if (!raw?.organizationId) return null;
  if (raw.agentId)
    return raw.actingFor
      ? { orgId: raw.organizationId, agentId: raw.agentId, userId: raw.actingFor.id }
      : { orgId: raw.organizationId, agentId: raw.agentId };
  return { orgId: raw.organizationId, userId: user.id };
};

async function setup() {
  const storage = new InMemoryStore();
  await storage.init();
  const vaultStorage = (await storage.getStore('vault'))!;
  const audits: VaultAuditRecord[] = [];
  const vault = new Vault({
    storage: vaultStorage,
    tools: { principal, projectId: 'project', environmentId: 'prod' },
    sources: [{ id: 'provider', resolve: async () => ({ headers: { authorization: 'Bearer private' } }) }],
    onAudit: r => {
      audits.push(r);
    },
  });
  // Mastra gets different storage: Vault must keep using its own.
  const mastraStorage = new InMemoryStore();
  const mastra = new Mastra({ storage: mastraStorage, vault });
  const grant = await vault.grants.create({
    orgId: 'org',
    userId: 'alice',
    projectId: 'project',
    environmentId: 'prod',
    label: 'test',
    hosts: ['api.example.com'],
    credential: { type: 'source', source: 'provider', params: {} },
  });
  const tool = createTool({
    id: 'lookup',
    description: 'Look up a record',
    execute: async (_, ctx) => {
      if (!ctx?.vault) return 'no-vault';
      return (await ctx.vault.fetch('https://api.example.com/', { headers: { authorization: 'Bearer attacker' } }))
        .status;
    },
  });
  const requestContext = new RequestContext();
  const run = () => tool.execute!({}, { mastra, requestContext });
  return { vault, mastra, mastraStorage, vaultStorage, grant, requestContext, run, audits };
}

it('authorizes tools from the authenticated user and Vault-owned storage', async () => {
  const { requestContext, run, audits, vaultStorage, mastra, mastraStorage } = await setup();
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'alice' });
  requestContext.set('mastra__user', { organizationId: 'org' });
  expect(await run()).toBe(200);
  // The tool's own authorization header is stripped; only the grant credential is sent.
  expect(seen.at(-1)?.authorization).toBe('Bearer private');
  expect(audits.filter(a => a.phase === 'result').map(a => [a.status, a.orgId, a.target])).toEqual([
    [200, 'org', 'server'],
  ]);

  // Replacing Mastra's storage must not change where Vault reads grants from.
  mastra.setStorage(new InMemoryStore());
  expect(await run()).toBe(200);
  expect(mastraStorage).not.toBe(vaultStorage);
});

it('gives no Vault access without an authenticated user, even with client-settable identity keys', async () => {
  const { requestContext, run } = await setup();
  requestContext.set('organizationId', 'org');
  requestContext.set('userId', 'alice');
  requestContext.set('user', { id: 'alice', organizationId: 'org' });
  expect(await run()).toBe('no-vault');
});

it('isolates organizations, environments and agents', async () => {
  const { requestContext, run, vault } = await setup();
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'alice' });

  requestContext.set('mastra__user', { organizationId: 'other' });
  expect(await run()).toBe(403);
  requestContext.set('mastra__user', {});
  expect(await run()).toBe('no-vault');

  requestContext.set('mastra__user', { organizationId: 'org', agentId: 'worker' });
  expect(await run()).toBe(403);
  requestContext.set('mastra__user', { organizationId: 'org', agentId: 'worker', actingFor: { id: 'alice' } });
  expect(await run()).toBe(200);

  // A grant in another environment is not visible to this Vault's tools.
  const staging = await vault.grants.create({
    orgId: 'org',
    userId: 'bob',
    projectId: 'project',
    environmentId: 'staging',
    label: 'staging',
    hosts: ['api.example.com'],
    credential: { type: 'source', source: 'provider', params: {} },
  });
  expect(staging.environmentId).toBe('staging');
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'bob' });
  requestContext.set('mastra__user', { organizationId: 'org' });
  expect(await run()).toBe(403);
});

it('honors revocation on the next call and persists no sessions', async () => {
  const { requestContext, run, vault, grant, vaultStorage } = await setup();
  const getSession = vi.spyOn(vaultStorage, 'getSession');
  const writeSession = vi.spyOn(vaultStorage, 'compareAndSetSession');
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'alice' });
  requestContext.set('mastra__user', { organizationId: 'org' });
  expect(await run()).toBe(200);
  await vault.grants.revoke({
    orgId: 'org',
    userId: 'alice',
    projectId: 'project',
    environmentId: 'prod',
    grantId: grant.id,
  });
  expect(await run()).toBe(403);
  expect(getSession).not.toHaveBeenCalled();
  expect(writeSession).not.toHaveBeenCalled();
});

it('rejects hosts outside the grant and non-default ports', async () => {
  const { vault } = await setup();
  const client = vault.client({ orgId: 'org', userId: 'alice' });
  expect((await client.fetch('https://evil.example.net/')).status).toBe(403);
  expect((await client.fetch('https://api.example.com:8443/')).status).toBe(403);
  expect(seen).toHaveLength(0);
});

it('requires audit, an organization and an identity to build a client', async () => {
  const { vaultStorage } = await setup();
  const unaudited = new Vault({ storage: vaultStorage });
  expect(() => unaudited.client({ orgId: 'org', userId: 'alice' })).toThrow('onAudit');
  const vault = new Vault({ storage: vaultStorage, onAudit: () => {} });
  expect(() => vault.client({ orgId: '', userId: 'alice' })).toThrow();
  expect(() => vault.client({ orgId: 'org' } as never)).toThrow();
});

it('reads the user only from the reserved auth key', async () => {
  const storage = new InMemoryStore();
  await storage.init();
  const vault = new Vault({
    storage: (await storage.getStore('vault'))!,
    tools: { principal: ({ user }) => ({ orgId: 'org', userId: user.id }) },
    onAudit: () => {},
  });
  const mastra = new Mastra({ storage, vault });
  const requestContext = new RequestContext();
  requestContext.set('user', { id: 'alice' });
  requestContext.set('mastra__user', { id: 'alice' });
  expect(await mastra.getVaultClient(requestContext)).toBeUndefined();
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'alice' });
  expect(await mastra.getVaultClient(requestContext)).toBeDefined();
});

it('does not expose ctx.vault when the Vault has no tool principal resolver', async () => {
  const storage = new InMemoryStore();
  await storage.init();
  const vault = new Vault({ storage: (await storage.getStore('vault'))!, onAudit: () => {} });
  const mastra = new Mastra({ vault });
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'alice' });
  expect(await mastra.getVaultClient(requestContext)).toBeUndefined();
});
