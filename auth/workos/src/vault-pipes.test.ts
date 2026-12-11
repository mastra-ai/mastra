import { HmacGrantSigner, Vault } from '@internal/auth/vault';
import { WorkOS } from '@workos-inc/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkOSPipesSource } from './vault-pipes';

/** Real WorkOS SDK and real Vault; only the network is faked (WorkOS API + upstream GitHub). */
describe('WorkOSPipesSource', () => {
  let tokenCalls: { provider: string; body: any }[];
  let upstream: Request[];
  let pipesResponse: () => unknown;
  let vault: Vault;
  let token: string;

  beforeEach(async () => {
    tokenCalls = [];
    upstream = [];
    let n = 0;
    pipesResponse = () => ({
      active: true,
      access_token: {
        object: 'access_token',
        access_token: `gho_${++n}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scopes: ['repo'],
        missing_scopes: [],
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        const m = url.pathname.match(/^\/data-integrations\/([^/]+)\/token$/);
        if (url.hostname === 'api.workos.com' && m) {
          tokenCalls.push({ provider: m[1]!, body: await req.json() });
          return Response.json(pipesResponse());
        }
        upstream.push(req);
        return new Response('{}', { status: 200 });
      }),
    );

    const workos = new WorkOS('sk_test', { clientId: 'client_1' });
    vault = new Vault({
      signer: new HmacGrantSigner([{ id: 'k', secret: 'k'.repeat(32) }]),
      sources: [new WorkOSPipesSource({ workos })],
    });
    await vault.addGrant({
      orgId: 'org_1',
      owner: { kind: 'user', id: 'user_1' },
      label: 'GitHub',
      hosts: ['api.github.com'],
      credential: { type: 'source', source: 'workos-pipes', params: { provider: 'github' } },
    });
    token = await vault.startSession({ orgId: 'org_1', user: { kind: 'user', id: 'user_1' } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('attaches the Pipes access token upstream and caches it until near expiry', async () => {
    const r1 = await vault.fetch(token, new Request('https://api.github.com/user'));
    await vault.fetch(token, new Request('https://api.github.com/repos'));
    expect(r1.status).toBe(200);
    expect(tokenCalls).toEqual([{ provider: 'github', body: expect.objectContaining({ user_id: 'user_1' }) }]);
    expect(upstream.map(r => r.headers.get('authorization'))).toEqual(['Bearer gho_1', 'Bearer gho_1']);
  });

  it('uses the organization connection when the grant asks for it', async () => {
    await vault.addGrant({
      orgId: 'org_1',
      owner: { kind: 'org', id: 'org_1' },
      label: 'Slack',
      hosts: ['slack.com'],
      credential: {
        type: 'source',
        source: 'workos-pipes',
        params: { provider: 'slack', connectionOwner: 'organization' },
      },
    });
    await vault.fetch(token, new Request('https://slack.com/api/chat.postMessage', { method: 'POST' }));
    expect(tokenCalls[0]).toMatchObject({
      provider: 'slack',
      body: { user_id: 'user_1', organization_id: 'org_1', connection_owner: 'organization' },
    });
  });

  it('refuses with 502 and never calls upstream when the user must reconnect', async () => {
    pipesResponse = () => ({ active: false, error: 'needs_reauthorization' });
    const res = await vault.fetch(token, new Request('https://api.github.com/user'));
    expect(res.status).toBe(502);
    expect(upstream).toHaveLength(0);
  });
});
