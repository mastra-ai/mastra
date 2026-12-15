/* oxlint-disable no-restricted-imports -- tests wire the provider into a real Mastra instance; the package itself only uses @internal/auth */
import { generateKeyPairSync } from 'node:crypto';
import { AgentIdentityAuth } from '@internal/auth/identity';
import type { AgentCaller } from '@internal/auth/identity';
import { Mastra } from '@mastra/core';
import { agentAuthDiscoveryRoutes, agentClientId, PROTECTED_RESOURCE_PATH } from '@mastra/core/identity/ee';
import { registerApiRoute } from '@mastra/core/server';
import { vaultPrincipalFromAgentIdentity } from '@mastra/core/vault/ee';
import { MastraServer } from '@mastra/hono';
import type { WorkOS as WorkOSClient } from '@workos-inc/node';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentClaims, CLIENT_ID, fakeWorkOSApi, signJwt } from './_test-utils/fake-workos';
import { WorkOSAgentIdentity } from './agent-identity';

const { WorkOS } = await vi.importActual<typeof import('@workos-inc/node')>('@workos-inc/node');

/**
 * Agent-to-agent flow over a real Hono server: a caller Mastra mints a WorkOS agent
 * token, and a receiving Mastra authenticates the request with AgentIdentityAuth.
 */
describe('agent-to-agent calls with WorkOS agent identity', () => {
  let api: ReturnType<typeof fakeWorkOSApi>;
  const newIdentity = () =>
    new WorkOSAgentIdentity({
      workos: new WorkOS('sk_test', { clientId: CLIENT_ID }) as unknown as WorkOSClient,
      organizationId: 'org_1',
    });

  async function startReceiver(requiredScopes?: string[], tenant?: string) {
    const identity = newIdentity();
    const mastra = new Mastra({
      logger: false,
      identity,
      server: {
        auth: new AgentIdentityAuth({ audience: CLIENT_ID, identity, requiredScopes }),
        apiRoutes: [
          registerApiRoute('/whoami', {
            method: 'GET',
            handler: c => {
              const requestContext = c.get('requestContext');
              if (tenant) {
                requestContext.set('organizationId', tenant);
                try {
                  return c.json(vaultPrincipalFromAgentIdentity({ requestContext }));
                } catch {
                  return c.text('Denied', 403);
                }
              }
              const caller = requestContext.get('user') as AgentCaller;
              return c.json({ id: caller.id, kind: caller.kind, scopes: caller.scopes, actingFor: caller.actingFor });
            },
          }),
        ],
      },
    });
    const app = new Hono();
    await new MastraServer({ app, mastra }).init();
    return (token?: string) =>
      app.request('http://localhost/whoami', { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  }

  beforeEach(() => {
    api = fakeWorkOSApi();
    vi.stubGlobal('fetch', vi.fn(api.fetchImpl));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lets a calling agent through with its minted token and exposes it as the caller', async () => {
    const call = await startReceiver(['tickets:read']);
    const { token } = await newIdentity().getToken({ agentId: 'support' });

    const res = await call(token);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'agent_reg_1', kind: 'agent', scopes: ['tickets:read', 'tickets:write'] });
  });

  it('binds only verified delegation and rejects a different Vault tenant', async () => {
    const call = await startReceiver(['tickets:read'], 'org_1');
    const principal = { orgId: 'org_1', agentId: JSON.stringify(['workos', 'agent_reg_1']) };
    expect(await (await call(signJwt(agentClaims({})))).json()).toEqual(principal);
    const delegated = signJwt(agentClaims({ act: { sub: 'user_42' } }));
    expect(await (await call(delegated)).json()).toEqual({ ...principal, userId: 'user_42' });
    const other = await startReceiver(['tickets:read'], 'org_2');
    expect((await other(delegated)).status).toBe(403);
  });

  it('exposes the user a delegated agent acts for', async () => {
    const call = await startReceiver();
    const res = await call(signJwt(agentClaims({ act: { sub: 'user_42' } })));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ actingFor: { id: 'user_42' } });
  });

  it('rejects missing, forged, expired, wrong-organization and wrong-audience tokens', async () => {
    const call = await startReceiver();
    const { privateKey: attackerKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const past = Math.floor(Date.now() / 1000) - 3600;

    for (const token of [
      undefined,
      'not-a-jwt',
      signJwt(agentClaims(), attackerKey),
      signJwt(agentClaims({ iat: past - 900, exp: past })),
      signJwt(agentClaims({ org_id: 'org_2' })),
      signJwt(agentClaims({ aud: 'someone_else' })),
    ]) {
      expect((await call(token)).status).toBe(401);
    }
  });

  it('rejects agents missing a required scope', async () => {
    const call = await startReceiver(['admin']);
    expect((await call(signJwt(agentClaims()))).status).toBe(401);
  });
});

describe('agent auth discovery (PRM, auth.md, CIMD)', () => {
  async function startServer() {
    const identity = new WorkOSAgentIdentity({
      workos: new WorkOS('sk_test', { clientId: CLIENT_ID }) as unknown as WorkOSClient,
    });
    const mastra = new Mastra({
      logger: false,
      identity,
      server: {
        auth: new AgentIdentityAuth({ audience: CLIENT_ID, identity }),
        apiRoutes: [
          ...agentAuthDiscoveryRoutes({
            baseUrl: 'https://api.acme.test/',
            serviceName: 'Acme',
            authorizationServers: ['https://acme.authkit.app'],
            scopesSupported: ['tickets:read'],
            agentAuth: {
              registerUri: 'https://acme.authkit.app/agent-auth',
              claimUri: 'https://acme.authkit.app/agent-auth/claim',
              identityTypesSupported: ['identity_assertion'],
            },
            agents: [{ id: 'support', name: 'Support Agent' }],
            agentJwksUri: 'https://api.acme.test/.well-known/jwks.json',
          }),
        ],
      },
    });
    const app = new Hono();
    await new MastraServer({ app, mastra }).init();
    return (path: string) => app.request(`http://localhost${path}`);
  }

  it('serves protected resource metadata without auth', async () => {
    const get = await startServer();
    const res = await get(PROTECTED_RESOURCE_PATH);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: 'https://api.acme.test',
      authorization_servers: ['https://acme.authkit.app'],
      scopes_supported: ['tickets:read'],
      bearer_methods_supported: ['header'],
      agent_auth: {
        skill: 'https://api.acme.test/auth.md',
        register_uri: 'https://acme.authkit.app/agent-auth',
        claim_uri: 'https://acme.authkit.app/agent-auth/claim',
        identity_types_supported: ['identity_assertion'],
      },
    });
  });

  it('serves auth.md as markdown pointing at the real endpoints', async () => {
    const get = await startServer();
    const res = await get('/auth.md');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    const body = await res.text();
    expect(body).toMatch(/^# auth\.md/);
    expect(body).toContain('https://api.acme.test/.well-known/oauth-protected-resource');
    expect(body).toContain('POST https://acme.authkit.app/agent-auth');
    expect(body).toContain('https://acme.authkit.app/agent-auth/claim/complete');
  });

  it('serves a CIMD whose client_id is its own URL, and 404s unknown agents', async () => {
    const get = await startServer();
    const res = await get('/agents/support/client-metadata.json');

    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc).toMatchObject({
      client_id: 'https://api.acme.test/agents/support/client-metadata.json',
      client_name: 'Support Agent',
      token_endpoint_auth_method: 'private_key_jwt',
      jwks_uri: 'https://api.acme.test/.well-known/jwks.json',
    });
    expect(doc.client_id).toBe(agentClientId('https://api.acme.test', 'support'));
    expect((await get('/agents/nope/client-metadata.json')).status).toBe(404);
  });

  it('does not serve authorization server metadata unless configured', async () => {
    const get = await startServer();
    expect((await get('/.well-known/oauth-authorization-server')).status).not.toBe(200);
  });
});
