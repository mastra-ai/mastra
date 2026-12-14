/* oxlint-disable no-restricted-imports -- tests wire the provider into a real Mastra instance; the package itself only uses @internal/auth */
import { generateKeyPairSync } from 'node:crypto';
import { Mastra } from '@mastra/core';
import type { WorkOS as WorkOSClient } from '@workos-inc/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentClaims, CLIENT_ID, fakeWorkOSApi, signJwt } from './_test-utils/fake-workos';
import { WorkOSAgentIdentity } from './agent-identity';

// The package shares one module cache (`isolate: false`) and other suites mock
// the SDK, so load the real one explicitly and fake only WorkOS's HTTP API.
const { WorkOS } = await vi.importActual<typeof import('@workos-inc/node')>('@workos-inc/node');

describe('WorkOSAgentIdentity', () => {
  let api: ReturnType<typeof fakeWorkOSApi>;
  let identity: WorkOSAgentIdentity;

  beforeEach(() => {
    api = fakeWorkOSApi();
    vi.stubGlobal('fetch', vi.fn(api.fetchImpl));
    const workos = new WorkOS('sk_test', { clientId: CLIENT_ID }) as unknown as WorkOSClient;
    identity = new WorkOSAgentIdentity({ workos, organizationId: 'org_1' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers each agent as one blueprint, reusing it on later calls', async () => {
    const first = await identity.register({ id: 'support', description: 'Support agent' });
    const again = await identity.register({ id: 'support' });

    expect(first).toMatchObject({ agentId: 'support', subject: 'agent_blueprint_1', provider: 'workos' });
    expect(again.subject).toBe(first.subject);
    expect(api.blueprints).toEqual([{ id: 'agent_blueprint_1', name: 'mastra:support' }]);
  });

  it('finds a blueprint created by another process instead of duplicating it', async () => {
    api.blueprints.push({ id: 'agent_blueprint_existing', name: 'mastra:support' });

    const record = await identity.register({ id: 'support' });

    expect(record.subject).toBe('agent_blueprint_existing');
    expect(api.calls.some(c => c.method === 'POST' && c.path === '/agents/blueprints')).toBe(false);
  });

  it('mints autonomous and user-delegated tokens from the agent blueprint', async () => {
    const autonomous = await identity.getToken({ agentId: 'support' });
    await identity.getToken({ agentId: 'support', subjectToken: 'user_access_token' });

    const mints = api.calls.filter(c => c.path.endsWith('/tokens'));
    expect(mints.map(c => c.path)).toEqual([
      '/agents/blueprints/agent_blueprint_1/tokens',
      '/agents/blueprints/agent_blueprint_1/tokens',
    ]);
    expect(mints[0]!.body).toMatchObject({ type: 'autonomous', organization_id: 'org_1' });
    expect(mints[1]!.body).toMatchObject({ type: 'user_delegated', user_access_token: 'user_access_token' });
    expect(autonomous).toMatchObject({ tokenType: 'Bearer', scopes: ['tickets:read'] });
    expect(autonomous.audience).toBeUndefined();
    expect(autonomous.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('rejects audience, scopes, and onBehalfOf instead of minting or returning a cached token', async () => {
    const cached = await identity.getToken({ agentId: 'support' });
    const mintCount = () => api.calls.filter(c => c.path.endsWith('/tokens')).length;
    expect(mintCount()).toBe(1);

    await expect(identity.getToken({ agentId: 'support', audience: 'https://api.example.com' })).rejects.toThrow(
      /audience/,
    );
    await expect(identity.getToken({ agentId: 'support', scopes: ['tickets:read'] })).rejects.toThrow(/scopes/);
    await expect(identity.getToken({ agentId: 'support', onBehalfOf: { id: 'user-1' } })).rejects.toThrow(/onBehalfOf/);
    await expect(
      identity.getToken({ agentId: 'support', subjectToken: 'user_access_token', audience: 'https://api.example.com' }),
    ).rejects.toThrow(/audience/);

    expect(mintCount()).toBe(1);
    expect(await identity.getToken({ agentId: 'support' })).toBe(cached);
  });

  it('reuses a valid autonomous token, re-mints near expiry, and drops it on revoke', async () => {
    const mintCount = () => api.calls.filter(c => c.path.endsWith('/tokens')).length;
    const first = await identity.getToken({ agentId: 'support' });
    expect(await identity.getToken({ agentId: 'support' })).toBe(first);
    expect(mintCount()).toBe(1);

    vi.useFakeTimers({ now: first.expiresAt.getTime() - 30_000, toFake: ['Date'] });
    try {
      await identity.getToken({ agentId: 'support' });
      expect(mintCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }

    await identity.revoke('support');
    await identity.getToken({ agentId: 'support' });
    expect(mintCount()).toBe(3);
  });

  it('refuses to mint an autonomous token without an organization', async () => {
    const noOrg = new WorkOSAgentIdentity({
      workos: new WorkOS('sk_test', { clientId: CLIENT_ID }) as unknown as WorkOSClient,
    });
    await expect(noOrg.getToken({ agentId: 'support' })).rejects.toThrow(/organizationId/);
  });

  it('verifies a minted token against the WorkOS JWKS', async () => {
    const { token } = await identity.getToken({ agentId: 'support' });

    expect(await identity.verifyToken(token, { requiredScopes: ['tickets:read'] })).toMatchObject({
      subject: 'agent_reg_1',
      provider: 'workos',
      agentId: 'support',
      scopes: ['tickets:read', 'tickets:write'],
      actingFor: undefined,
    });
  });

  it('reads scopes from the WorkOS permissions claim', async () => {
    const token = signJwt(agentClaims({ permissions: ['billing:read'] }));

    expect((await identity.verifyToken(token))?.scopes).toEqual(['billing:read']);
    expect(await identity.verifyToken(token, { requiredScopes: ['tickets:read'] })).toBeNull();
  });

  it('reports the delegating user of an on-behalf-of token', async () => {
    const verified = await identity.verifyToken(signJwt(agentClaims({ act: { sub: 'user_42' } })));
    expect(verified?.actingFor).toEqual({ id: 'user_42' });
  });

  it('rejects forged, expired, wrong-audience and under-scoped tokens', async () => {
    const { privateKey: attackerKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const past = Math.floor(Date.now() / 1000) - 3600;

    expect(await identity.verifyToken(signJwt(agentClaims(), attackerKey))).toBeNull();
    expect(await identity.verifyToken(signJwt(agentClaims({ iat: past - 900, exp: past })))).toBeNull();
    expect(await identity.verifyToken(signJwt(agentClaims({ aud: 'someone_else' })))).toBeNull();
    expect(await identity.verifyToken(signJwt(agentClaims()), { requiredScopes: ['admin'] })).toBeNull();
  });

  it('is reachable from Mastra', async () => {
    const mastra = new Mastra({ logger: false, identity });
    expect(mastra.getIdentity()).toBe(identity);
  });
});
