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

    await identity.revoke({ agentId: 'support' });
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

    expect(await identity.verifyToken({ audience: CLIENT_ID, token, requiredScopes: ['tickets:read'] })).toMatchObject({
      subject: 'agent_reg_1',
      organizationId: 'org_1',
      blueprintId: 'agent_blueprint_1',
      provider: 'workos',
      agentId: 'support',
      scopes: ['tickets:read', 'tickets:write'],
      actingFor: undefined,
    });
    expect((await identity.getIdentity({ agentId: 'support' }))?.blueprintId).toBe('agent_blueprint_1');
  });

  it('reads scopes from the WorkOS permissions claim', async () => {
    const token = signJwt(agentClaims({ permissions: ['billing:read'] }));

    expect((await identity.verifyToken({ audience: CLIENT_ID, token }))?.scopes).toEqual(['billing:read']);
    expect(await identity.verifyToken({ audience: CLIENT_ID, token, requiredScopes: ['tickets:read'] })).toBeNull();
  });

  it('reports the delegating user of an on-behalf-of token', async () => {
    const verified = await identity.verifyToken({
      audience: CLIENT_ID,
      token: signJwt(agentClaims({ act: { sub: 'user_42' } })),
    });
    expect(verified?.actingFor).toEqual({ id: 'user_42' });
  });

  it('rejects forged, expired, wrong-audience and under-scoped tokens', async () => {
    const { privateKey: attackerKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const past = Math.floor(Date.now() / 1000) - 3600;

    expect(await identity.verifyToken({ audience: CLIENT_ID, token: signJwt(agentClaims(), attackerKey) })).toBeNull();
    expect(
      await identity.verifyToken({ audience: CLIENT_ID, token: signJwt(agentClaims({ iat: past - 900, exp: past })) }),
    ).toBeNull();
    expect(
      await identity.verifyToken({ audience: CLIENT_ID, token: signJwt(agentClaims({ aud: 'someone_else' })) }),
    ).toBeNull();
    expect(
      await identity.verifyToken({ audience: CLIENT_ID, token: signJwt(agentClaims()), requiredScopes: ['admin'] }),
    ).toBeNull();
  });

  it('rejects a user access token that satisfies the WorkOS agent claim check', async () => {
    const now = Math.floor(Date.now() / 1000);
    const userToken = signJwt({
      iss: 'https://api.workos.com',
      aud: 'client_test',
      sub: 'user_01',
      jti: 'jti_user',
      org_id: 'org_1',
      iat: now,
      exp: now + 900,
      sid: 'session_user',
      auth_time: now,
      sub_profile: 'user',
    });
    const connectToken = signJwt({
      iss: 'https://api.workos.com',
      aud: 'client_test',
      sub: 'user_01',
      jti: 'jti_connect',
      org_id: 'org_1',
      iat: now,
      exp: now + 900,
    });

    expect(await identity.verifyToken({ audience: CLIENT_ID, token: userToken })).toBeNull();
    expect(await identity.verifyToken({ audience: CLIENT_ID, token: connectToken })).toBeNull();
    expect(
      await identity.verifyToken({
        audience: CLIENT_ID,
        token: signJwt(agentClaims({ agent_blueprint_id: undefined, sub_profile: 'ai_agent' })),
      }),
    ).toMatchObject({ subject: 'agent_reg_1' });
  });

  it('is reachable from Mastra', async () => {
    const mastra = new Mastra({ logger: false, identity });
    expect(mastra.getIdentity()).toBe(identity);
  });

  it('rejects an empty subjectToken and a delegated organizationId without using the autonomous cache', async () => {
    const cached = await identity.getToken({ agentId: 'support' });
    const posts = () => api.calls.filter(call => call.path.endsWith('/tokens')).length;
    const before = posts();

    await expect(identity.getToken({ agentId: 'support', subjectToken: '' })).rejects.toThrow(/empty subjectToken/i);
    await expect(
      identity.getToken({ agentId: 'support', subjectToken: 'user_access_token', organizationId: 'org_other' }),
    ).rejects.toThrow(/organizationId/);
    expect(posts()).toBe(before);
    expect(await identity.getToken({ agentId: 'support' })).toBe(cached);
  });

  it('creates one blueprint when two first registrations overlap', async () => {
    const [first, second] = await Promise.all([
      identity.register({ id: 'support' }),
      identity.register({ id: 'support' }),
    ]);

    expect(first).toEqual(second);
    expect(first.blueprintId).toBe(first.subject);
    expect(api.calls.filter(call => call.method === 'POST' && call.path === '/agents/blueprints')).toHaveLength(1);
  });

  it('uses the blueprint a conflicting create already stored', async () => {
    api.hooks.conflictNextCreate = true;

    const record = await identity.register({ id: 'support' });

    expect(record.blueprintId).toBe('agent_blueprint_1');
    expect(api.blueprints).toHaveLength(1);
  });

  it('revokes a session created by an in-flight autonomous request and does not refill the cache', async () => {
    let releaseMint!: () => void;
    let enteredMint!: () => void;
    const mintEntered = new Promise<void>(resolve => {
      enteredMint = resolve;
    });
    api.hooks.beforeMint = () => {
      enteredMint();
      return new Promise(resolve => {
        releaseMint = resolve;
      });
    };
    const inflight = identity.getToken({ agentId: 'support', organizationId: 'org_2' });
    await mintEntered;

    let revokeFinished = false;
    const revoking = identity.revoke({ agentId: 'support' }).then(() => {
      revokeFinished = true;
    });
    await Promise.resolve();
    expect(revokeFinished).toBe(false);

    releaseMint();
    const second = await inflight;
    await revoking;
    api.hooks.beforeMint = undefined;

    expect(api.sessions.every(session => session.status === 'revoked')).toBe(true);
    const third = await identity.getToken({ agentId: 'support', organizationId: 'org_2' });
    expect(third.token).not.toBe(second.token);
  });

  it('does not issue until the last overlapping revocation response completes', async () => {
    await identity.getToken({ agentId: 'support' });
    const tokenPosts = () => api.calls.filter(call => call.path.endsWith('/tokens'));
    const postsAtWait = tokenPosts().length;

    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let enteredFirst!: () => void;
    let enteredSecond!: () => void;
    const firstEntered = new Promise<void>(resolve => {
      enteredFirst = resolve;
    });
    const secondEntered = new Promise<void>(resolve => {
      enteredSecond = resolve;
    });
    let revokeHits = 0;
    let finalResponseSeq = 0;
    api.hooks.beforeRevokeSession = async () => {
      revokeHits += 1;
      if (revokeHits === 1) {
        enteredFirst();
        await new Promise<void>(resolve => {
          releaseFirst = resolve;
        });
        return;
      }
      enteredSecond();
      await new Promise<void>(resolve => {
        releaseSecond = resolve;
      });
      // Seq is assigned when the request starts. Record it as the response returns, so a token
      // request that started during the hold cannot sort after this response.
      finalResponseSeq = api.calls.at(-1)?.seq ?? 0;
    };

    const first = identity.revoke({ agentId: 'support' });
    await firstEntered;
    // A session created after the first scan is still active when the second revoke lists.
    api.sessions.push({
      id: 'agent_instance_session_extra',
      agentBlueprintId: 'agent_blueprint_1',
      status: 'active',
    });
    const second = identity.revoke({ agentId: 'support' });
    const waiting = identity.getToken({ agentId: 'support', organizationId: 'org_2' });

    // Long enough for an ungated request to reach WorkOS. One microtask is not.
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(tokenPosts()).toHaveLength(postsAtWait);

    releaseFirst();
    await secondEntered;
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(tokenPosts()).toHaveLength(postsAtWait);

    releaseSecond();
    await first;
    await second;
    api.hooks.beforeRevokeSession = undefined;
    const issued = await waiting;
    expect(tokenPosts().some(call => call.seq > finalResponseSeq)).toBe(true);
    expect(issued.token).toBeTruthy();
  });

  it('issues while license validation is pending and denies a cache hit after rejection', async () => {
    const previous = {
      NODE_ENV: process.env.NODE_ENV,
      MASTRA_DEV: process.env.MASTRA_DEV,
      MASTRA_LICENSE_KEY: process.env.MASTRA_LICENSE_KEY,
      MASTRA_EE_LICENSE: process.env.MASTRA_EE_LICENSE,
    };
    process.env.NODE_ENV = 'production';
    delete process.env.MASTRA_DEV;
    delete process.env.MASTRA_EE_LICENSE;
    process.env.MASTRA_LICENSE_KEY = 'LIC-pending';
    const { clearLicenseCache, isLicenseValid, startLicenseValidation } = await import('@internal/auth/ee');
    clearLicenseCache();
    let resolveValidation!: (response: Response) => void;
    const validation = new Promise<Response>(resolve => {
      resolveValidation = resolve;
    });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes('/validate')) return validation;
      return api.fetchImpl(input, init);
    });

    try {
      expect(isLicenseValid()).toBe(true);
      const cached = await identity.getToken({ agentId: 'support' });
      const posts = api.calls.filter(call => call.path.endsWith('/tokens')).length;

      resolveValidation(
        new Response(JSON.stringify({ valid: false, code: 'INVALID_KEY', reason: 'rejected' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await expect(startLicenseValidation()).resolves.toBe(false);
      expect(isLicenseValid()).toBe(false);
      await expect(identity.getToken({ agentId: 'support' })).rejects.toThrow(/\[mastra\/auth-ee\] Agent identity/);
      await expect(identity.verifyToken({ audience: CLIENT_ID, token: cached.token })).rejects.toThrow(
        /\[mastra\/auth-ee\] Agent identity/,
      );
      expect(api.calls.filter(call => call.path.endsWith('/tokens'))).toHaveLength(posts);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      clearLicenseCache();
    }
  });

  it('denies a token when the license is rejected while issuance is in flight', async () => {
    const previous = {
      NODE_ENV: process.env.NODE_ENV,
      MASTRA_DEV: process.env.MASTRA_DEV,
      MASTRA_LICENSE_KEY: process.env.MASTRA_LICENSE_KEY,
      MASTRA_EE_LICENSE: process.env.MASTRA_EE_LICENSE,
    };
    process.env.NODE_ENV = 'production';
    delete process.env.MASTRA_DEV;
    delete process.env.MASTRA_EE_LICENSE;
    process.env.MASTRA_LICENSE_KEY = 'LIC-pending';
    const { clearLicenseCache, isLicenseValid, startLicenseValidation } = await import('@internal/auth/ee');
    clearLicenseCache();
    let resolveValidation!: (response: Response) => void;
    const validation = new Promise<Response>(resolve => {
      resolveValidation = resolve;
    });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes('/validate')) return validation;
      return api.fetchImpl(input, init);
    });

    let releaseMint!: () => void;
    let enteredMint!: () => void;
    const mintEntered = new Promise<void>(resolve => {
      enteredMint = resolve;
    });
    api.hooks.beforeMint = () => {
      enteredMint();
      return new Promise(resolve => {
        releaseMint = resolve;
      });
    };

    try {
      expect(isLicenseValid()).toBe(true);
      const pending = identity.getToken({ agentId: 'support', organizationId: 'org_inflight' });
      await mintEntered;
      resolveValidation(
        new Response(JSON.stringify({ valid: false, code: 'INVALID_KEY', reason: 'rejected' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await expect(startLicenseValidation()).resolves.toBe(false);
      releaseMint();
      await expect(pending).rejects.toThrow(/\[mastra\/auth-ee\] Agent identity/);
      expect(api.sessions.some(session => session.status === 'active')).toBe(true);
      api.hooks.beforeMint = undefined;
      await expect(identity.getToken({ agentId: 'support', organizationId: 'org_inflight' })).rejects.toThrow(
        /\[mastra\/auth-ee\] Agent identity/,
      );
    } finally {
      api.hooks.beforeMint = undefined;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      clearLicenseCache();
    }
  });

  it('denies a token when the license is rejected while verification is in flight', async () => {
    const previous = {
      NODE_ENV: process.env.NODE_ENV,
      MASTRA_DEV: process.env.MASTRA_DEV,
      MASTRA_LICENSE_KEY: process.env.MASTRA_LICENSE_KEY,
      MASTRA_EE_LICENSE: process.env.MASTRA_EE_LICENSE,
    };
    process.env.NODE_ENV = 'production';
    delete process.env.MASTRA_DEV;
    delete process.env.MASTRA_EE_LICENSE;
    process.env.MASTRA_LICENSE_KEY = 'LIC-pending';
    const { clearLicenseCache, startLicenseValidation } = await import('@internal/auth/ee');
    clearLicenseCache();
    let resolveValidation!: (response: Response) => void;
    const validation = new Promise<Response>(resolve => {
      resolveValidation = resolve;
    });
    const workos = new WorkOS('sk_test', { clientId: CLIENT_ID }) as unknown as WorkOSClient;
    const validate = workos.agents.validateCredential.bind(workos.agents);
    let releaseVerify!: () => void;
    let enteredVerify!: () => void;
    const verifyEntered = new Promise<void>(resolve => {
      enteredVerify = resolve;
    });
    workos.agents.validateCredential = (async (options: Parameters<typeof validate>[0]) => {
      enteredVerify();
      await new Promise<void>(resolve => {
        releaseVerify = resolve;
      });
      return validate(options);
    }) as typeof workos.agents.validateCredential;
    const local = new WorkOSAgentIdentity({ workos, organizationId: 'org_1' });
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes('/validate')) return validation;
      return api.fetchImpl(input, init);
    });

    try {
      const issued = await local.getToken({ agentId: 'support' });
      const verifying = local.verifyToken({ audience: CLIENT_ID, token: issued.token });
      await verifyEntered;
      resolveValidation(
        new Response(JSON.stringify({ valid: false, code: 'INVALID_KEY', reason: 'rejected' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await expect(startLicenseValidation()).resolves.toBe(false);
      releaseVerify();
      await expect(verifying).rejects.toThrow(/\[mastra\/auth-ee\] Agent identity/);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      clearLicenseCache();
    }
  });
});
