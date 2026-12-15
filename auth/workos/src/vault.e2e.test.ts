/* oxlint-disable no-restricted-imports -- tests wire the vault into a real Mastra instance; the package itself only uses @internal/auth */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Mastra } from '@mastra/core';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import {
  githubVaultCliEnv,
  createRemoteVaultClient,
  HmacGrantSigner,
  Vault,
  VAULT_TOKEN_HEADER,
  VAULT_TOKEN_KEY,
  vaultProxyRoutes,
} from '@mastra/core/vault/ee';
import type { VaultAuditRecord } from '@mastra/core/vault/ee';
import { LocalSandbox } from '@mastra/core/workspace';
import { MastraServer } from '@mastra/hono';
import { WorkOS } from '@workos-inc/node';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformVault, githubPlatformVault } from '../../../packages/platform/src/platform-vault';
import { WorkOSPipesSource } from './vault-pipes';

/** A Mastra app with a vault backed by WorkOS Pipes; only the network (WorkOS + GitHub) is faked. */
describe('Mastra vault delivery with WorkOS Pipes', () => {
  const httpFetch = globalThis.fetch;
  let records: VaultAuditRecord[];
  let upstream: Request[];
  let mastra: Mastra;
  let token: string;

  let pipes: WorkOSPipesSource;
  let issued: number;
  beforeEach(async () => {
    records = [];
    issued = 0;
    upstream = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === '127.0.0.1') return httpFetch(req);
        if (new URL(req.url).hostname === 'api.workos.com') {
          issued++;
          return Response.json({
            active: true,
            access_token: {
              object: 'access_token',
              access_token: 'gho_secret',
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              scopes: ['repo'],
              missing_scopes: [],
            },
          });
        }
        upstream.push(req);
        return Response.json({ login: 'octocat' });
      }),
    );

    pipes = new WorkOSPipesSource({ workos: new WorkOS('sk_test', { clientId: 'client_1' }) });
    const vault = new Vault({
      signer: new HmacGrantSigner([{ id: 'k', secret: 'k'.repeat(32) }]),
      sources: [pipes],
      onAudit: async record => {
        records.push(record);
      },
    });
    await vault.addGrant({
      orgId: 'org_1',
      owner: { kind: 'user', id: 'user_1' },
      label: 'GitHub',
      hosts: ['api.github.com'],
      credential: { type: 'source', source: 'workos-pipes', params: { provider: 'github' } },
    });
    token = await vault.startSession({ orgId: 'org_1', user: { kind: 'user', id: 'user_1' } });
    mastra = new Mastra({ logger: false, vault, server: { apiRoutes: vaultProxyRoutes({ githubCli: true }) } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('gives tools a vault fetch that attaches the credential without exposing it', async () => {
    const seen: unknown[] = [];
    const tool = createTool({
      id: 'github-me',
      description: 'Look up the GitHub user',
      execute: async (_input, { vault }) => {
        const res = await vault!.fetch('https://api.github.com/user');
        seen.push(Object.fromEntries(res.headers), await res.clone().text());
        return res.json();
      },
    });
    const requestContext = new RequestContext([[VAULT_TOKEN_KEY, token]]);

    const result = await tool.execute!({}, { mastra, requestContext });

    expect(result).toEqual({ login: 'octocat' });
    expect(upstream.map(r => r.headers.get('authorization'))).toEqual(['Bearer gho_secret']);
    expect(JSON.stringify(seen)).not.toContain('gho_secret');
  });

  it('runs one unchanged tool with static, Pipes and Platform credentials', async () => {
    const local = new Vault({ signer: new HmacGrantSigner([{ id: 'k', secret: 'x'.repeat(32) }]) });
    await local.addGrant({
      orgId: 'org_1',
      owner: { kind: 'user', id: 'user_1' },
      label: 'GitHub',
      hosts: ['api.github.com'],
      credential: { type: 'static', secret: 'local', prefix: 'Bearer ' },
    });
    const remote = new PlatformVault({
      proxyUrl: 'https://proxy.test',
      getGrant: () => 'sandbox',
      adapters: githubPlatformVault(),
    });
    const tool = createTool({
      id: 'me',
      description: 'GitHub user',
      execute: async (_, ctx) => (await ctx.vault!.fetch('https://api.github.com/user')).json(),
    });
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'user_1' });
    requestContext.set('organizationId', 'org_1');
    for (const app of [
      new Mastra({ logger: false, vault: local }),
      mastra,
      new Mastra({ logger: false, vault: remote }),
    ]) {
      expect(await tool.execute!({}, { mastra: app, requestContext })).toEqual({ login: 'octocat' });
    }
    expect(upstream.map(r => r.headers.get('authorization'))).toEqual([
      'Bearer local',
      'Bearer gho_secret',
      `Bearer ghp_placeholder${'0'.repeat(25)}`,
    ]);
    expect(upstream[2]?.headers.get('x-sandbox-grant')).toBe('sandbox');
  });

  it('limits automatic Pipes sessions to one authenticated tool invocation', async () => {
    const vault = mastra.getVault()!;
    const started = vi.spyOn(vault, 'startSession');
    const tool = createTool({
      id: 'read',
      description: 'Read GitHub',
      execute: async (_, ctx) => {
        const response = await ctx.vault!.fetch('https://api.github.com/user');
        if (response.ok) throw new Error('tool failed');
        return response.status;
      },
    });
    const context = new RequestContext();
    context.set(MASTRA_NORMALIZED_USER_KEY, { id: 'user_1' });
    const run = async () => tool.execute!({}, { mastra, requestContext: context });
    await expect(run()).rejects.toThrow('organizationId');
    context.set('organizationId', 'org_other');
    expect(await run()).toBe(403);
    context.set('organizationId', 'org_1');
    await expect(run()).rejects.toThrow('tool failed');
    expect(upstream.map(r => r.headers.get('authorization'))).toEqual(['Bearer gho_secret']);
    expect(started.mock.calls).toHaveLength(2);
    for (const [session] of started.mock.calls) {
      expect((await vault.store.getSession({ sessionId: session.sessionId! }))?.active).toBe(false);
    }
    expect(context.get(VAULT_TOKEN_KEY)).toBeUndefined();
  });

  it('refuses tool requests when the run has no vault session', async () => {
    const tool = createTool({
      id: 'github-me',
      description: 'Look up the GitHub user',
      execute: async (_input, { vault }) => (await vault!.fetch('https://api.github.com/user')).status,
    });

    expect(await tool.execute!({}, { mastra })).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  describe('proxy route', () => {
    async function proxy(path: string, init: RequestInit = {}) {
      const app = new Hono();
      await new MastraServer({ app, mastra, prefix: '/mastra' }).init();
      return app.request(`http://localhost/vault/proxy${path}`, init);
    }

    it('forwards to the target host with the credential and strips the session token', async () => {
      const res = await proxy('/api.github.com/repos/o/r/issues?state=open', {
        method: 'POST',
        headers: { [VAULT_TOKEN_HEADER]: token, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'hi' }),
      });

      expect(res.status).toBe(200);
      const [req] = upstream;
      expect(req!.method).toBe('POST');
      expect(req!.url).toBe('https://api.github.com/repos/o/r/issues?state=open');
      expect(req!.headers.get('authorization')).toBe('Bearer gho_secret');
      expect(req!.headers.get(VAULT_TOKEN_HEADER)).toBeNull();
      expect(await req!.json()).toEqual({ title: 'hi' });
    });

    it.each(['local', 'pipes'])('rotates and revokes %s access on sandbox teardown', async mode => {
      const vault = mastra.getVault()!;
      const host = mode === 'local' ? 'local.test' : 'api.github.com';
      if (mode === 'local')
        await vault.addGrant({
          orgId: 'org_1',
          owner: { kind: 'user', id: 'user_1' },
          label: 'local',
          hosts: [host],
          credential: { type: 'static', secret: 'static-test-key', prefix: 'Bearer ' },
        });
      const app = new Hono();
      await new MastraServer({ app, mastra, prefix: '/mastra' }).init();
      const server = createServer(async (req, res) => {
        const response = await app.request(req.url!, {
          headers: { [VAULT_TOKEN_HEADER]: String(req.headers[VAULT_TOKEN_HEADER]) },
        });
        res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('Missing port');
        const options = {
          orgId: 'org_1',
          sandboxId: 'box',
          userId: 'user_1',
          proxyUrl: `http://127.0.0.1:${addr.port}/vault/proxy`,
          delivery: { type: 'local' as const },
        };
        const request = (value: string) => proxy(`/${host}/user`, { headers: { [VAULT_TOKEN_HEADER]: value } });
        const binding = await vault.bindSandbox(options);
        const first = binding.config.env.MASTRA_VAULT_TOKEN!;
        expect((await request(first)).status).toBe(403);
        const input =
          mode === 'local'
            ? {
                label: 'local',
                hosts: [host],
                credential: { type: 'static' as const, secret: 'static-test-key', prefix: 'Bearer ' },
              }
            : pipes.github();
        const grant = await binding.grants.add(input);
        expect((await request(first)).status).toBe(200);
        expect(await binding.grants.list()).toMatchObject([{ id: grant.id }]);
        await binding.grants.revoke({ grantId: grant.id });
        expect((await request(first)).status).toBe(403);
        await binding.grants.add(input);
        expect(upstream[0]?.headers.get('authorization')).toBe(
          mode === 'local' ? 'Bearer static-test-key' : 'Bearer gho_secret',
        );
        const other = await vault.bindSandbox({ ...options, orgId: 'org_2' });
        expect((await request(other.config.env.MASTRA_VAULT_TOKEN!)).status).toBe(403);
        await other.revoke();
        const config = await binding.renew();
        expect((await request(first)).status).toBe(401);
        const sandbox = new LocalSandbox({ ...config, workingDirectory: process.cwd() });
        await sandbox.start();
        const second = config.env.MASTRA_VAULT_TOKEN!;
        try {
          const result = await sandbox.executeCommand(process.execPath, [
            '--input-type=module',
            '-e',
            `
          import crypto from "node:crypto"; const {MASTRA_VAULT_PROXY_URL,MASTRA_VAULT_TOKEN}=process.env;
          const response=await fetch(MASTRA_VAULT_PROXY_URL+'/${host}/user',{headers:{'x-mastra-vault-token':MASTRA_VAULT_TOKEN}});
          console.log(JSON.stringify({status:response.status,body:await response.json(),headers:[...response.headers],env:Object.values(process.env).map(v=>crypto.createHash('sha256').update(v).digest('hex'))}));`,
          ]);
          expect(JSON.parse(result.stdout)).toMatchObject({ status: 200, body: { login: 'octocat' } });
          for (const secret of ['static-test-key', 'gho_secret'])
            expect(JSON.parse(result.stdout).env).not.toContain(createHash('sha256').update(secret).digest('hex'));
          expect(result.stdout + result.stderr).not.toMatch(/gho_secret|static-test-key/);
          expect(upstream).toHaveLength(2);
          expect(upstream[1]?.headers.get('authorization')).toBe(
            mode === 'local' ? 'Bearer static-test-key' : 'Bearer gho_secret',
          );
          expect(upstream[1]?.headers.has(VAULT_TOKEN_HEADER)).toBe(false);
        } finally {
          await sandbox._destroy();
        }
        expect((await request(second)).status).toBe(401);
        await expect(binding.renew()).rejects.toThrow('revoked');
        const service = await vault.bind({ ...options, target: { type: 'server', id: 'worker' } });
        const client = createRemoteVaultClient({
          proxyUrl: options.proxyUrl,
          getToken: () => service.config.env.MASTRA_VAULT_TOKEN!,
        });
        const worker = new Mastra({ logger: false, vault: client });
        const read = () => worker.getVaultClient()!.fetch(`https://${host}/user?private=value`);
        expect((await read()).status).toBe(403);
        await service.grants.add(input);
        expect(await (await read()).json()).toEqual({ login: 'octocat' });
        await service.renew();
        expect((await read()).status).toBe(200);
        await service.taint({ reason: 'unexpected activity' });
        expect((await read()).status).toBe(401);
        for (const [id, target] of [
          [service.id, 'server'],
          [binding.id, 'sandbox'],
        ]) {
          for (const phase of ['forward', 'result'])
            expect(records).toContainEqual(expect.objectContaining({ bindingId: id, target, phase, status: 200 }));
        }
        expect(JSON.stringify(records)).not.toMatch(/private=value|gho_secret|static-test-key/);
        await expect(vault.bindSandbox({ ...options, delivery: { type: 'remote' } })).rejects.toThrow('HTTPS');
      } finally {
        server.close();
      }
    });

    it('does not send a granted request when the audit sink rejects the write', async () => {
      const vault = new Vault({
        onAudit: async () => {
          throw new Error('Audit offline');
        },
      });
      const binding = await vault.bind({
        target: { type: 'server', id: 'worker' },
        orgId: 'org_1',
        userId: 'user_1',
        proxyUrl: 'https://vault.test/vault/proxy',
      });
      await binding.grants.add({
        label: 'test',
        hosts: ['api.github.com'],
        credential: { type: 'static', secret: 'test-key' },
      });
      await expect(
        vault.fetch({
          token: binding.config.env.MASTRA_VAULT_TOKEN,
          request: new Request('https://api.github.com/user'),
        }),
      ).rejects.toThrow('Audit offline');
      expect(upstream).toHaveLength(0);
      await binding.revoke();
    });

    it('routes CLI requests only through explicitly granted GitHub hosts', async () => {
      const vault = mastra.getVault()!;
      const proxyUrl = 'https://vault.test/vault/proxy';
      const binding = await vault.bindSandbox({
        sandboxId: 'cli',
        orgId: 'org_1',
        userId: 'user_1',
        proxyUrl,
        delivery: { type: 'e2b' },
      });
      const env = githubVaultCliEnv({ proxyUrl });
      const headers = binding.config.network!.rules[env.GH_HOST!]![0]!.transform.headers;
      const app = new Hono();
      await new MastraServer({ app, mastra, prefix: '/mastra' }).init();
      const request = (path: string) => app.request(path, { headers });
      await binding.grants.add(pipes.github());
      expect((await request('/api/v3/user')).status).toBe(200);
      const git = '/v1/vault/git/org/repo.git/info/refs?service=git-upload-pack';
      expect((await request(git)).status).toBe(403);
      await binding.grants.add(pipes.githubGit());
      expect((await request('/v1/vault/git/settings')).status).toBe(403);
      expect((await request(git)).status).toBe(200);
      expect(upstream[1]?.headers.get('authorization')).toBe(`Basic ${btoa('x-access-token:gho_secret')}`);
      expect(upstream[1]?.url).toBe('https://github.com/org/repo.git/info/refs?service=git-upload-pack');
      await binding.revoke();
    });

    it('refreshes only the selected sandbox and permanently taints its lease', async () => {
      const vault = mastra.getVault()!;
      const create = (sandboxId: string) =>
        vault.bindSandbox({
          sandboxId,
          orgId: 'org_1',
          userId: 'user_1',
          proxyUrl: 'https://vault.test/vault/proxy',
          delivery: { type: 'remote' },
        });
      const a = await create('a'),
        b = await create('b');
      const request = (binding: typeof a) =>
        proxy('/api.github.com/user', { headers: { [VAULT_TOKEN_HEADER]: binding.config.env.MASTRA_VAULT_TOKEN! } });
      const grant = await a.grants.add(pipes.github());
      expect((await request(b)).status).toBe(403);
      await b.grants.add(pipes.github());
      await request(a);
      await request(b);
      await a.grants.refresh({ grantId: grant.id });
      await request(a);
      await request(b);
      expect(issued).toBe(3);
      await a.taint({ reason: 'unexpected activity' });
      expect((await request(a)).status).toBe(401);
      await expect(a.renew()).rejects.toThrow('revoked');
      expect((await request(b)).status).toBe(200);
      await b.revoke();
    });

    it('keeps native grants outside the sandbox and expires abandoned leases', async () => {
      const vault = mastra.getVault()!;
      const options = {
        sandboxId: 'box',
        orgId: 'org_1',
        userId: 'user_1',
        proxyUrl: 'https://vault.test/vault/proxy',
      };
      const e2b = await vault.bindSandbox({ ...options, delivery: { type: 'e2b' } });
      await e2b.grants.add(pipes.github());
      const headers = e2b.config.network!.rules['vault.test']![0]!.transform.headers;
      expect(e2b.config.env.MASTRA_VAULT_TOKEN).toBeUndefined();
      expect((await proxy('/api.github.com/user', { headers })).status).toBe(200);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(e2b.refreshAtMs + 60001);
        expect((await proxy('/api.github.com/user', { headers })).status).toBe(401);
      } finally {
        vi.useRealTimers();
        await e2b.revoke();
      }
      const secrets = new Map<string, string>();
      const daytona = await vault.bindSandbox({
        ...options,
        delivery: {
          type: 'daytona',
          createSecret: async ({ token, host, sessionId }) => {
            expect(host).toBe('vault.test');
            secrets.set(sessionId, token);
            return {
              name: sessionId,
              remove: async () => {
                secrets.delete(sessionId);
              },
            };
          },
        },
      });
      await daytona.grants.add(pipes.github());
      const grant = secrets.get(daytona.config.secrets!.MASTRA_VAULT_TOKEN!)!;
      expect(JSON.stringify(daytona.config)).not.toContain(grant);
      const request = () => proxy('/api.github.com/user', { headers: { [VAULT_TOKEN_HEADER]: grant } });
      expect((await request()).status).toBe(200);
      await daytona.config.onDestroy();
      expect(secrets.size).toBe(0);
      expect((await request()).status).toBe(401);
    });

    it('rejects missing tokens and hosts without a grant', async () => {
      expect((await proxy('/api.github.com/user')).status).toBe(401);
      expect((await proxy('/evil.com/steal', { headers: { [VAULT_TOKEN_HEADER]: token } })).status).toBe(403);
      expect(upstream).toHaveLength(0);
    });
  });
});
