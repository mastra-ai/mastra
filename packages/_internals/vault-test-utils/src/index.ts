/** @license Mastra Enterprise License - see ee/LICENSE */
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { Mastra } from '@mastra/core';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '@mastra/core/request-context';
import {
  createRemoteVaultClient,
  HmacGrantSigner,
  Vault,
  VAULT_TOKEN_HEADER,
  vaultPrincipalFromAgentIdentity,
  vaultPrincipalFromAuth,
  vaultProxyRoutes,
} from '@mastra/core/vault/ee';
import type { VaultAuditRecord, VaultBinding, VaultOptions } from '@mastra/core/vault/ee';
import { LocalSandbox } from '@mastra/core/workspace';
import { MastraServer } from '@mastra/hono';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

interface Fixture {
  host: string;
  secret: string;
  grant: Parameters<VaultBinding['grants']['add']>[0];
  options?: Pick<VaultOptions, 'sources' | 'connections'>;
}

async function listen(app: Hono, cleanup: (fn: () => void) => void) {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  cleanup(() => {
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  return `http://127.0.0.1:${address.port}`;
}

export function createVaultBindingTests({
  name,
  setup,
}: {
  name: string;
  setup: (context: {
    listen: (app: Hono) => Promise<string>;
    orgId: string;
    userId: string;
  }) => Fixture | Promise<Fixture>;
}) {
  describe(name, () => {
    it('blocks other principals, ungranted hosts and mismatched connection references before forwarding', async ({
      onTestFinished,
    }) => {
      const owner = { orgId: 'org_1', userId: 'user_1' };
      const { host, grant, options } = await setup({ ...owner, listen: app => listen(app, onTestFinished) });
      const forwarded: string[] = [];
      const vault = new Vault({
        ...options,
        signer: new HmacGrantSigner([{ id: 'test', secret: crypto.randomUUID() }]),
        onAudit: () => {},
        fetch: async input => {
          forwarded.push(input instanceof Request ? input.url : input.toString());
          return new Response('ok');
        },
      });
      const bind = async (principal: typeof owner | ReturnType<typeof vaultPrincipalFromAgentIdentity>) => {
        const binding = await vault.bindSandbox({
          ...principal,
          sandboxId: crypto.randomUUID(),
          delivery: { type: 'local' },
          proxyUrl: 'http://localhost',
        });
        onTestFinished(() => binding.revoke());
        return binding;
      };
      const read = async (binding: VaultBinding, hostname = host) => {
        const response = await vault.fetch({
          token: binding.config.env.MASTRA_VAULT_TOKEN!,
          request: new Request(`https://${hostname}/user`),
        });
        return response.status;
      };
      const requestContext = new RequestContext();
      const caller = { kind: 'agent', provider: 'workos', subject: 'agent_1', organizationId: owner.orgId };
      requestContext.set('mastra__user', { ...caller, actingFor: { id: owner.userId } });
      const allowed = await bind(vaultPrincipalFromAgentIdentity({ requestContext }));
      requestContext.set('mastra__user', { ...caller, owner: { id: owner.userId } });
      await allowed.grants.add(grant);
      expect(await read(allowed)).toBe(200);
      expect(await read(allowed, `${host}.invalid`)).toBe(403);
      for (const principal of [
        vaultPrincipalFromAgentIdentity({ requestContext }),
        { ...owner, orgId: 'org_2' },
        { ...owner, userId: 'user_2' },
      ]) {
        const other = await bind(principal);
        expect(await read(other)).toBe(403);
        if ('connection' in grant) {
          await expect(other.grants.add(grant)).rejects.toThrow();
          expect(await other.grants.list()).toEqual([]);
          expect(await read(other)).toBe(403);
        }
      }
      if ('connection' in grant) {
        const wrong = await bind(owner);
        for (const connection of [
          { ...grant.connection, connectionId: 'unavailable' },
          { ...grant.connection, integrationId: 'invalid' },
        ]) {
          await expect(wrong.grants.add({ ...grant, connection })).rejects.toThrow();
        }
        await expect(wrong.grants.add({ ...grant, hosts: [host, 'other.invalid'] })).rejects.toThrow();
        expect(await wrong.grants.list()).toEqual([]);
        expect(await read(wrong)).toBe(403);
      }
      expect(forwarded).toEqual([`https://${host}/user`]);
    });

    it('revokes, restores and permanently taints sandbox access independently of the server', async ({
      onTestFinished,
    }) => {
      const principal = { orgId: 'org_1', userId: 'user_1' };
      const { host, secret, grant, options } = await setup({
        ...principal,
        listen: app => listen(app, onTestFinished),
      });
      const records: VaultAuditRecord[] = [];
      const received: string[] = [];
      const upstream = new Hono();
      upstream.get('/user', c => {
        received.push(c.req.path);
        if (c.req.header('authorization') !== `Bearer ${secret}` || c.req.header(VAULT_TOKEN_HEADER))
          return c.text('unauthorized', 401);
        return c.json({ login: 'octocat' }, 200, { authorization: `Bearer ${secret}` });
      });
      const origin = await listen(upstream, onTestFinished);
      const vault = new Vault({
        ...options,
        signer: new HmacGrantSigner([{ id: 'test', secret: crypto.randomUUID() }]),
        onAudit: async record => {
          records.push({ ...record });
        },
        fetch: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input.toString());
          expect(url.origin).toBe(`https://${host}`);
          return fetch(origin + url.pathname + url.search, init);
        },
      });
      const mastra = new Mastra({ logger: false, vault, server: { apiRoutes: vaultProxyRoutes() } });
      const app = new Hono();
      await new MastraServer({ app, mastra, prefix: '/mastra' }).init();
      const proxyUrl = `${await listen(app, onTestFinished)}/vault/proxy`;
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'forged' });
      requestContext.set('organizationId', principal.orgId);
      expect(() => vaultPrincipalFromAuth({ requestContext })).toThrow('authenticated user');
      requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: principal.userId });
      requestContext.set('mastra__user', { kind: 'agent', id: principal.userId });
      expect(() => vaultPrincipalFromAuth({ requestContext })).toThrow('authenticated user');
      requestContext.set('mastra__user', { id: principal.userId });
      requestContext.set('organizationId', ' ');
      expect(() => vaultPrincipalFromAuth({ requestContext })).toThrow('organizationId');
      requestContext.set('organizationId', principal.orgId);
      const common = { ...vaultPrincipalFromAuth({ requestContext }), proxyUrl, delivery: { type: 'local' as const } };
      const server = await vault.bind({ ...common, target: { type: 'server', id: 'worker' } });
      onTestFinished(() => server.revoke());
      const sandbox = await vault.bindSandbox({ ...common, sandboxId: 'box' });
      onTestFinished(() => sandbox.revoke());
      const box = new LocalSandbox({ ...sandbox.config, workingDirectory: process.cwd() });
      await box.start();
      onTestFinished(() => box._destroy());
      const client = createRemoteVaultClient({ proxyUrl, getToken: () => server.config.env.MASTRA_VAULT_TOKEN! });
      const path = `${host}/user?private=value`;
      const readServer = async () => {
        const response = await client.fetch(`https://${path}`);
        return { status: response.status, headers: [...response.headers], body: await response.json() };
      };
      const readSandbox = async () => {
        if (!box.executeCommand) throw new Error('Local sandbox cannot execute commands');
        const result = await box.executeCommand(process.execPath, [
          '--input-type=module',
          '-e',
          `
          const {MASTRA_VAULT_PROXY_URL, MASTRA_VAULT_TOKEN} = process.env;
          const response = await fetch(MASTRA_VAULT_PROXY_URL + '/' + process.argv[1], {headers:{'${VAULT_TOKEN_HEADER}':MASTRA_VAULT_TOKEN}});
          console.log(JSON.stringify({status:response.status, headers:[...response.headers], body:await response.json()}));
        `,
          path,
        ]);
        expect(result.exitCode, result.stderr).toBe(0);
        return JSON.parse(result.stdout);
      };
      async function check(target: 'server' | 'sandbox', status: number) {
        const before = received.length;
        const offset = records.length;
        const binding = target === 'server' ? server : sandbox;
        const response = await (target === 'server' ? readServer() : readSandbox());
        expect(response.status).toBe(status);
        expect(JSON.stringify([response, binding.config.env])).not.toContain(secret);
        const events = records.slice(offset);
        expect(received.length - before).toBe(status === 200 ? 1 : 0);
        if (status === 200) {
          expect(response.body).toEqual({ login: 'octocat' });
          expect(events).toMatchObject(
            ['forward', 'result'].map(phase => ({ phase, status, target, bindingId: binding.id })),
          );
        } else {
          expect(events).toMatchObject([{ status, rejection: expect.any(String) }]);
        }
      }
      await server.grants.add(grant);
      await check('sandbox', 403);
      const first = await sandbox.grants.add(grant);
      await check('server', 200);
      await check('sandbox', 200);
      await sandbox.grants.revoke({ grantId: first.id });
      await check('sandbox', 403);
      await check('server', 200);
      await sandbox.grants.add(grant);
      await check('sandbox', 200);
      await sandbox.taint({ reason: 'unexpected activity' });
      await check('sandbox', 401);
      await expect(sandbox.renew()).rejects.toThrow('revoked');
      await expect(sandbox.grants.add(grant)).rejects.toThrow('revoked');
      await check('server', 200);
      expect(JSON.stringify(records)).not.toContain(secret);
      expect(JSON.stringify(records)).not.toContain('private=value');
    });
  });
}
