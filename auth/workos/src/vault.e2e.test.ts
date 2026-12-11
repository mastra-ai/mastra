/* oxlint-disable no-restricted-imports -- tests wire the vault into a real Mastra instance; the package itself only uses @internal/auth */
import { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { HmacGrantSigner, Vault, VAULT_TOKEN_HEADER, VAULT_TOKEN_KEY, vaultProxyRoutes } from '@mastra/core/vault/ee';
import { MastraServer } from '@mastra/hono';
import { WorkOS } from '@workos-inc/node';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkOSPipesSource } from './vault-pipes';

/** A Mastra app with a vault backed by WorkOS Pipes; only the network (WorkOS + GitHub) is faked. */
describe('Mastra vault delivery with WorkOS Pipes', () => {
  let upstream: Request[];
  let mastra: Mastra;
  let token: string;

  beforeEach(async () => {
    upstream = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname === 'api.workos.com') {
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

    const vault = new Vault({
      signer: new HmacGrantSigner([{ id: 'k', secret: 'k'.repeat(32) }]),
      sources: [new WorkOSPipesSource({ workos: new WorkOS('sk_test', { clientId: 'client_1' }) })],
    });
    await vault.addGrant({
      orgId: 'org_1',
      owner: { kind: 'user', id: 'user_1' },
      label: 'GitHub',
      hosts: ['api.github.com'],
      credential: { type: 'source', source: 'workos-pipes', params: { provider: 'github' } },
    });
    token = await vault.startSession({ orgId: 'org_1', user: { kind: 'user', id: 'user_1' } });
    mastra = new Mastra({ logger: false, vault, server: { apiRoutes: vaultProxyRoutes() } });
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
      await new MastraServer({ app, mastra }).init();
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

    it('rejects missing tokens and hosts without a grant', async () => {
      expect((await proxy('/api.github.com/user')).status).toBe(401);
      expect((await proxy('/evil.com/steal', { headers: { [VAULT_TOKEN_HEADER]: token } })).status).toBe(403);
      expect(upstream).toHaveLength(0);
    });
  });
});
