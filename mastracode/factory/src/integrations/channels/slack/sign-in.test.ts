import { afterEach, describe, expect, it, vi } from 'vitest';

import { createStateSigner } from '../../../state-signing.js';

import { createAccountLinkingRoutes } from '../account-linking.js';
import { slackSignIn } from './sign-in.js';

type SlackRouteDeps = Omit<Parameters<typeof createAccountLinkingRoutes>[0], 'platformId' | 'signIn'> & {
  oidc?: Parameters<typeof slackSignIn>[0];
};

function createSlackConnectRoutes({ oidc, ...deps }: SlackRouteDeps) {
  return createAccountLinkingRoutes({ ...deps, platformId: 'slack', signIn: oidc && slackSignIn(oidc) });
}

function fakeAuth(tenant: { orgId?: string; userId: string } | undefined) {
  return {
    enabled: () => tenant !== undefined,
    ensureUser: vi.fn().mockResolvedValue(tenant),
    tenant: () => tenant,
    isOrganizationAdmin: vi.fn().mockResolvedValue(false),
  } as any;
}

function fakeStore() {
  const saveAccountLink = vi.fn().mockResolvedValue({ userId: 'x', linkedAt: new Date() });
  const listAccountLinksForUser = vi.fn().mockResolvedValue([]);
  const deleteAccountLinkForUser = vi.fn().mockResolvedValue(true);
  const setDefaultFactory = vi.fn().mockResolvedValue(true);
  return {
    store: { saveAccountLink, listAccountLinksForUser, deleteAccountLinkForUser, setDefaultFactory } as any,
    saveAccountLink,
    listAccountLinksForUser,
    deleteAccountLinkForUser,
    setDefaultFactory,
  };
}

function fakeProjects(factories: Array<{ id: string }>) {
  return {
    get: vi.fn(async ({ id }: { id: string }) => factories.find(f => f.id === id) ?? null),
    list: vi.fn(async () => factories),
  } as any;
}

// Minimal Hono-ish context: query() + json body + redirect() + json().
function fakeCtx(state?: string, body?: unknown, extraQuery?: Record<string, string>) {
  return {
    req: {
      query: (k: string) => (k === 'state' ? state : extraQuery?.[k]),
      json: vi
        .fn()
        .mockImplementation(() => (body === undefined ? Promise.reject(new Error('no body')) : Promise.resolve(body))),
    },
    redirect: vi.fn((url: string) => ({ redirectedTo: url })),
    json: vi.fn((payload: unknown, status?: number) => ({ payload, status: status ?? 200 })),
  } as any;
}

function getHandler(routes: ReturnType<typeof createSlackConnectRoutes>, method = 'GET', path = '/connect/slack') {
  // registerApiRoute returns { path, method, handler, ... }
  const route = routes.find(r => (r as any).method === method && (r as any).path === path);
  return (route as any).handler as (c: any) => Promise<any>;
}

describe('/connect/slack route', () => {
  // The Slack-side entry point carries no identity and writes no link — it
  // only lands the visitor on Connections, where the OIDC flow (which
  // makes Slack assert the account) starts.
  it('redirects to the connections surface without writing a link', async () => {
    const { store, saveAccountLink } = fakeStore();
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ orgId: 'org-9', userId: 'user-9' }),
      accountLinks: store,
      tenantStateSigner: createStateSigner('secret'),
      oidc: {
        clientId: 'client-1',
        clientSecret: 'shh',
        redirectBaseUrl: 'https://tunnel.example',
        uiOrigin: 'http://localhost:5173',
      },
    });

    await getHandler(routes)(fakeCtx());

    expect(saveAccountLink).not.toHaveBeenCalled();
  });

  it('redirects signed-out visitors too, since it reads no tenant', async () => {
    const { store, saveAccountLink } = fakeStore();
    const routes = createSlackConnectRoutes({ auth: fakeAuth(undefined), accountLinks: store });
    const c = fakeCtx();

    await getHandler(routes)(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('/settings/connections');
  });

  it('ignores a state query parameter entirely', async () => {
    const { store, saveAccountLink } = fakeStore();
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ orgId: 'org-9', userId: 'user-9' }),
      accountLinks: store,
    });
    const c = fakeCtx('anything-at-all');

    await getHandler(routes)(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('/settings/connections');
  });
});

describe('/web/channel-accounts routes', () => {
  it('lists only the caller own links as payloads', async () => {
    const { store, listAccountLinksForUser } = fakeStore();
    const linkedAt = new Date('2026-07-23T17:57:43.368Z');
    listAccountLinksForUser.mockResolvedValue([
      { platform: 'slack', externalTeamId: 'T-1', externalUserId: 'U-1', userId: 'user-9', linkedAt },
    ]);
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ orgId: 'org-9', userId: 'user-9' }),
      accountLinks: store,
    });
    const c = fakeCtx();

    const result = await getHandler(routes, 'GET', '/web/channel-accounts')(c);

    expect(listAccountLinksForUser).toHaveBeenCalledWith('user-9');
    expect(result.payload).toEqual({
      platform: 'slack',
      accounts: [
        {
          platform: 'slack',
          externalTeamId: 'T-1',
          externalUserId: 'U-1',
          linkedAt: '2026-07-23T17:57:43.368Z',
        },
      ],
      canConnect: false,
    });
  });

  it('rejects unauthenticated list/delete calls', async () => {
    const { store, listAccountLinksForUser, deleteAccountLinkForUser } = fakeStore();
    const routes = createSlackConnectRoutes({
      auth: fakeAuth(undefined),
      accountLinks: store,
    });

    const listResult = await getHandler(routes, 'GET', '/web/channel-accounts')(fakeCtx());
    const deleteResult = await getHandler(
      routes,
      'DELETE',
      '/web/channel-accounts',
    )(fakeCtx(undefined, { platform: 'slack', externalTeamId: 'T-1', externalUserId: 'U-1' }));

    expect(listResult.status).toBe(401);
    expect(deleteResult.status).toBe(401);
    expect(listAccountLinksForUser).not.toHaveBeenCalled();
    expect(deleteAccountLinkForUser).not.toHaveBeenCalled();
  });

  it('deletes with the caller tenant userId guard', async () => {
    const { store, deleteAccountLinkForUser } = fakeStore();
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ orgId: 'org-9', userId: 'user-9' }),
      accountLinks: store,
    });
    const c = fakeCtx(undefined, { platform: 'slack', externalTeamId: 'T-1', externalUserId: 'U-1' });

    const result = await getHandler(routes, 'DELETE', '/web/channel-accounts')(c);

    expect(deleteAccountLinkForUser).toHaveBeenCalledWith({
      userId: 'user-9',
      platform: 'slack',
      externalTeamId: 'T-1',
      externalUserId: 'U-1',
    });
    expect(result.payload).toEqual({ deleted: true });
  });

  it('400s a delete without the full sender key', async () => {
    const { store, deleteAccountLinkForUser } = fakeStore();
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ userId: 'user-9' }),
      accountLinks: store,
    });
    const c = fakeCtx(undefined, { platform: 'slack' });

    const result = await getHandler(routes, 'DELETE', '/web/channel-accounts')(c);

    expect(result.status).toBe(400);
    expect(deleteAccountLinkForUser).not.toHaveBeenCalled();
  });

  it('lists include the default factory when set', async () => {
    const { store, listAccountLinksForUser } = fakeStore();
    const linkedAt = new Date('2026-07-23T17:57:43.368Z');
    listAccountLinksForUser.mockResolvedValue([
      {
        platform: 'slack',
        externalTeamId: 'T-1',
        externalUserId: 'U-1',
        userId: 'user-9',
        defaultFactoryProjectId: 'fp-1',
        linkedAt,
      },
    ]);
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ orgId: 'org-9', userId: 'user-9' }),
      accountLinks: store,
    });

    const result = await getHandler(routes, 'GET', '/web/channel-accounts')(fakeCtx());

    expect(result.payload.accounts[0].defaultFactoryProjectId).toBe('fp-1');
  });
});

describe('PATCH /web/channel-accounts/default-factory', () => {
  const senderKey = { platform: 'slack', externalTeamId: 'T-1', externalUserId: 'U-1' };

  function patchRoutes(overrides?: Partial<Parameters<typeof createSlackConnectRoutes>[0]>) {
    const { store, setDefaultFactory } = fakeStore();
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ orgId: 'org-9', userId: 'user-9' }),
      accountLinks: store,
      projects: fakeProjects([{ id: 'fp-1' }, { id: 'fp-2' }]),
      ...overrides,
    });
    const handler = getHandler(routes, 'PATCH', '/web/channel-accounts/default-factory');
    return { handler, setDefaultFactory };
  }

  it('sets the default factory on the caller own link', async () => {
    const { handler, setDefaultFactory } = patchRoutes();

    const result = await handler(fakeCtx(undefined, { ...senderKey, factoryProjectId: 'fp-2' }));

    expect(setDefaultFactory).toHaveBeenCalledWith({
      userId: 'user-9',
      ...senderKey,
      factoryProjectId: 'fp-2',
    });
    expect(result.payload).toEqual({ updated: true });
  });

  it('clears the default with an explicit null (no factory lookup)', async () => {
    const projects = fakeProjects([{ id: 'fp-1' }]);
    const { handler, setDefaultFactory } = patchRoutes({ projects });

    const result = await handler(fakeCtx(undefined, { ...senderKey, factoryProjectId: null }));

    expect(projects.get).not.toHaveBeenCalled();
    expect(setDefaultFactory).toHaveBeenCalledWith({ userId: 'user-9', ...senderKey, factoryProjectId: null });
    expect(result.payload).toEqual({ updated: true });
  });

  it('rejects a factory that does not exist in the caller org', async () => {
    const { handler, setDefaultFactory } = patchRoutes();

    const result = await handler(fakeCtx(undefined, { ...senderKey, factoryProjectId: 'fp-elsewhere' }));

    expect(result.status).toBe(400);
    expect(setDefaultFactory).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated calls', async () => {
    const { handler, setDefaultFactory } = patchRoutes({ auth: fakeAuth(undefined) });

    const result = await handler(fakeCtx(undefined, { ...senderKey, factoryProjectId: 'fp-1' }));

    expect(result.status).toBe(401);
    expect(setDefaultFactory).not.toHaveBeenCalled();
  });

  it('400s when factoryProjectId is missing entirely', async () => {
    const { handler, setDefaultFactory } = patchRoutes();

    const result = await handler(fakeCtx(undefined, { ...senderKey }));

    expect(result.status).toBe(400);
    expect(setDefaultFactory).not.toHaveBeenCalled();
  });
});

describe('/connect/slack/oidc (Sign in with Slack)', () => {
  const tenantSigner = createStateSigner('secret');
  const oidc = {
    clientId: 'client-1',
    clientSecret: 'shh',
    redirectBaseUrl: 'https://tunnel.example',
    uiOrigin: 'http://localhost:5173',
  };

  function oidcRoutes(overrides?: Partial<Parameters<typeof createSlackConnectRoutes>[0]>, storedDefault?: string) {
    const { store, saveAccountLink, setDefaultFactory } = fakeStore();
    if (storedDefault) {
      saveAccountLink.mockResolvedValue({
        userId: 'user-9',
        defaultFactoryProjectId: storedDefault,
        linkedAt: new Date(),
      });
    }
    const routes = createSlackConnectRoutes({
      auth: fakeAuth({ orgId: 'org-9', userId: 'user-9' }),
      accountLinks: store,
      tenantStateSigner: tenantSigner,
      oidc,
      ...overrides,
    });
    return { routes, saveAccountLink, setDefaultFactory };
  }

  /** Unsigned JWT with the given payload — claims validation only, no signature. */
  function makeIdToken(claims: Record<string, unknown>): string {
    return `x.${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}.y`;
  }

  const validClaims = {
    iss: 'https://slack.com',
    aud: 'client-1',
    exp: Math.floor(Date.now() / 1000) + 300,
    'https://slack.com/team_id': 'T-77',
    'https://slack.com/user_id': 'U-77',
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('start redirects to Slack authorize with a tenant-and-Factory-bound signed state', async () => {
    const { routes } = oidcRoutes();
    const c = fakeCtx(undefined, undefined, { factoryId: 'fp-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/start')(c);

    const target = new URL(c.redirect.mock.calls[0][0]);
    expect(target.origin + target.pathname).toBe('https://slack.com/openid/connect/authorize');
    expect(target.searchParams.get('response_type')).toBe('code');
    expect(target.searchParams.get('scope')).toBe('openid profile');
    expect(target.searchParams.get('client_id')).toBe('client-1');
    expect(target.searchParams.get('redirect_uri')).toBe('https://tunnel.example/connect/slack/oidc/callback');
    // The state round-trips the initiating tenant and Factory, plus the nonce
    // the callback burns to keep the binding single-use.
    expect(tenantSigner.verify(target.searchParams.get('state') ?? undefined)).toEqual({
      orgId: 'org-9',
      userId: 'user-9',
      factoryProjectId: 'fp-1',
      nonce: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });

  it('start sends signed-out visitors through login without losing the initiating Factory', async () => {
    const { routes } = oidcRoutes({ auth: fakeAuth(undefined) });
    const c = fakeCtx(undefined, undefined, { factoryId: 'fp-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/start')(c);

    const target = c.redirect.mock.calls[0][0];
    expect(target.startsWith('/auth/login?returnTo=')).toBe(true);
    expect(decodeURIComponent(target)).toContain('/connect/slack/oidc/start?factoryId=fp-1');
  });

  it('start errors out when OIDC is not configured', async () => {
    const { routes } = oidcRoutes({ oidc: undefined });
    const c = fakeCtx();

    await getHandler(routes, 'GET', '/connect/slack/oidc/start')(c);

    expect(c.redirect).toHaveBeenCalledWith('/?slack=error');
  });

  it('callback exchanges the code and writes the link for the state tenant', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(fetchMock).toHaveBeenCalledWith('https://slack.com/api/openid.connect.token', expect.anything());
    const body = fetchMock.mock.calls[0][1].body as URLSearchParams;
    expect(body.get('code')).toBe('code-1');
    expect(body.get('client_id')).toBe('client-1');
    expect(body.get('redirect_uri')).toBe('https://tunnel.example/connect/slack/oidc/callback');
    expect(saveAccountLink).toHaveBeenCalledWith({
      platform: 'slack',
      externalTeamId: 'T-77',
      externalUserId: 'U-77',
      orgId: 'org-9',
      userId: 'user-9',
      externalTeamName: undefined,
      externalUserName: undefined,
    });
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/settings/connections?slack=connected');
  });

  it('callback returns to the initiating Factory Slack settings', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }) }),
    );
    const { routes } = oidcRoutes();
    const state = tenantSigner.sign('org-9', 'user-9', { factoryProjectId: 'fp-1' });
    const c = fakeCtx(state, undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(c.redirect).toHaveBeenCalledWith(
      'http://localhost:5173/factories/fp-1/settings/connections/slack?slack=connected',
    );
  });

  it('callback links a personal account with no org id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }) }),
    );
    const { routes, saveAccountLink } = oidcRoutes({ auth: fakeAuth({ userId: 'solo' }) });
    const c = fakeCtx(tenantSigner.sign('', 'solo'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(saveAccountLink).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: undefined, userId: 'solo', externalTeamId: 'T-77', externalUserId: 'U-77' }),
    );
  });

  it('callback stores display names from the profile claims when present', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        id_token: makeIdToken({ ...validClaims, name: 'Caleb Barnes', 'https://slack.com/team_name': 'Kepler' }),
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(saveAccountLink).toHaveBeenCalledWith(
      expect.objectContaining({ externalTeamName: 'Kepler', externalUserName: 'Caleb Barnes' }),
    );
  });

  it('callback rejects a forged state without calling Slack or writing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx('tampered.state', undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it('callback rejects an id_token minted for a different client (aud mismatch)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, id_token: makeIdToken({ ...validClaims, aud: 'someone-else' }) }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it('callback rejects an expired id_token', async () => {
    const expired = { ...validClaims, exp: Math.floor(Date.now() / 1000) - 1 };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, id_token: makeIdToken(expired) }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it('callback refuses to bind twice off one signed state', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const handler = getHandler(routes, 'GET', '/connect/slack/oidc/callback');
    // One state, captured and replayed — the second run carries an attacker's
    // own fresh code and must not bind anything to the initiating tenant.
    const state = tenantSigner.sign('org-9', 'user-9');

    await handler(fakeCtx(state, undefined, { code: 'code-1' }));
    const replay = fakeCtx(state, undefined, { code: 'code-2' });
    await handler(replay);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(saveAccountLink).toHaveBeenCalledTimes(1);
    expect(replay.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it('callback gives the token exchange a deadline and fails closed when it is missed', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }));
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    // A hung token endpoint must not hold the request open indefinitely, and a
    // failed exchange must never bind an account.
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it('callback rejects an id_token with no expiry claim', async () => {
    const { exp: _dropped, ...noExp } = validClaims;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, id_token: makeIdToken(noExp) }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it.each([
    ['has no team_id', { 'https://slack.com/team_id': undefined }],
    ['has no user_id', { 'https://slack.com/user_id': undefined }],
    ['comes from another issuer', { iss: 'https://issuer.example' }],
  ])('callback links nothing when the id_token %s', async (_case, claims) => {
    const id_token = makeIdToken({ ...validClaims, ...claims });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, id_token }) }));
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it('callback surfaces a failed token exchange as an error redirect', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: false, error: 'invalid_code' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'bad' });

    await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/?slack=error');
  });

  it('list reports canConnect when OIDC is configured', async () => {
    const { routes } = oidcRoutes();
    const result = await getHandler(routes, 'GET', '/web/channel-accounts')(fakeCtx());
    expect(result.payload).toEqual({ platform: 'slack', accounts: [], canConnect: true });
  });

  it('routes the Connect card deep link to the settings surface', async () => {
    const { routes, saveAccountLink } = oidcRoutes();
    const c = fakeCtx();

    await getHandler(routes, 'GET', '/connect/slack')(c);

    expect(saveAccountLink).not.toHaveBeenCalled();
    expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/settings/connections');
  });

  describe('turned-away message replay', () => {
    const replayQuery = { thread: 'slack:C-1:1797.1', message: '1797.2' };

    it('sends a Connect card naming a message straight into the OIDC flow', async () => {
      const { routes } = oidcRoutes();
      const c = fakeCtx(undefined, undefined, replayQuery);

      await getHandler(routes, 'GET', '/connect/slack')(c);

      expect(c.redirect).toHaveBeenCalledWith(
        '/connect/slack/oidc/start?thread=slack%3AC-1%3A1797.1&message=1797.2',
      );
    });

    it('carries the message through login and the signed state', async () => {
      const signedOut = oidcRoutes({ auth: fakeAuth(undefined) });
      const loginCtx = fakeCtx(undefined, undefined, replayQuery);
      await getHandler(signedOut.routes, 'GET', '/connect/slack/oidc/start')(loginCtx);
      expect(decodeURIComponent(loginCtx.redirect.mock.calls[0][0])).toContain(
        '/connect/slack/oidc/start?thread=slack%3AC-1%3A1797.1&message=1797.2',
      );

      const { routes } = oidcRoutes();
      const c = fakeCtx(undefined, undefined, replayQuery);
      await getHandler(routes, 'GET', '/connect/slack/oidc/start')(c);
      const state = new URL(c.redirect.mock.calls[0][0]).searchParams.get('state') ?? undefined;
      expect(JSON.parse(tenantSigner.verify(state)!.replay!)).toEqual({
        threadId: 'slack:C-1:1797.1',
        messageId: '1797.2',
      });
    });

    it('callback hands the connected account and the message to onAccountLinked', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }) }),
      );
      const onAccountLinked = vi.fn().mockResolvedValue(undefined);
      const { routes } = oidcRoutes({ onAccountLinked });
      const replay = JSON.stringify({ threadId: 'slack:C-1:1797.1', messageId: '1797.2' });
      const c = fakeCtx(tenantSigner.sign('org-9', 'user-9', { replay }), undefined, { code: 'code-1' });

      await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

      expect(onAccountLinked).toHaveBeenCalledWith(
        { platform: 'slack', externalTeamId: 'T-77', externalUserId: 'U-77' },
        { threadId: 'slack:C-1:1797.1', messageId: '1797.2' },
      );
    });

    it('callback redirects without waiting for onAccountLinked, and logs when it fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }) }),
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let fail!: (error: Error) => void;
      const { routes } = oidcRoutes({ onAccountLinked: () => new Promise((_, reject) => (fail = reject)) });
      const replay = JSON.stringify({ threadId: 'slack:C-1:1797.1', messageId: '1797.2' });
      const c = fakeCtx(tenantSigner.sign('org-9', 'user-9', { replay }), undefined, { code: 'code-1' });

      await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);
      expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/settings/connections?slack=connected');

      const error = new Error('slack down');
      fail(error);
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith('[slack] Could not pick up the message sent before connecting:', error),
      );
      warn.mockRestore();
    });

    it('callback runs nothing when the flow did not start from a Connect card', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }) }),
      );
      const onAccountLinked = vi.fn().mockResolvedValue(undefined);
      const { routes } = oidcRoutes({ onAccountLinked });
      const c = fakeCtx(tenantSigner.sign('org-9', 'user-9'), undefined, { code: 'code-1' });

      await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);

      expect(onAccountLinked).not.toHaveBeenCalled();
    });
  });

  describe('callback default factory', () => {
    async function connect(
      factories: Array<{ id: string }> | null,
      opts: { storedDefault?: string; orgId?: string; projects?: any } = {},
    ) {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, id_token: makeIdToken(validClaims) }) }),
      );
      const projects = opts.projects ?? (factories ? fakeProjects(factories) : undefined);
      const { routes, setDefaultFactory } = oidcRoutes({ projects }, opts.storedDefault);
      const c = fakeCtx(tenantSigner.sign(opts.orgId ?? 'org-9', 'user-9'), undefined, { code: 'code-1' });
      await getHandler(routes, 'GET', '/connect/slack/oidc/callback')(c);
      return { c, setDefaultFactory, projects };
    }

    it('defaults a new link to the org only factory', async () => {
      const { c, setDefaultFactory } = await connect([{ id: 'fp-1' }]);
      expect(setDefaultFactory).toHaveBeenCalledWith({
        platform: 'slack',
        externalTeamId: 'T-77',
        externalUserId: 'U-77',
        userId: 'user-9',
        factoryProjectId: 'fp-1',
      });
      expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/settings/connections?slack=connected');
    });

    it('sets nothing when the org has no factory', async () => {
      const { setDefaultFactory } = await connect([]);
      expect(setDefaultFactory).not.toHaveBeenCalled();
    });

    it('leaves the choice to the user when the org has several factories', async () => {
      const { setDefaultFactory } = await connect([{ id: 'fp-1' }, { id: 'fp-2' }]);
      expect(setDefaultFactory).not.toHaveBeenCalled();
    });

    it('keeps an existing default that still exists', async () => {
      const projects = {
        get: vi.fn(async ({ id }: { id: string }) => (id === 'fp-2' ? { id: 'fp-2' } : null)),
        list: vi.fn(async () => [{ id: 'fp-1' }]),
      };
      const { setDefaultFactory } = await connect(null, { storedDefault: 'fp-2', projects });
      expect(setDefaultFactory).not.toHaveBeenCalled();
      expect(projects.list).not.toHaveBeenCalled();
    });

    it('replaces a stale default with the only factory', async () => {
      const { setDefaultFactory } = await connect([{ id: 'fp-1' }], { storedDefault: 'fp-gone' });
      expect(setDefaultFactory).toHaveBeenCalledWith(expect.objectContaining({ factoryProjectId: 'fp-1' }));
    });

    it('sets nothing for a personal account with no org', async () => {
      const { setDefaultFactory, projects } = await connect([{ id: 'fp-1' }], { orgId: '' });
      expect(setDefaultFactory).not.toHaveBeenCalled();
      expect(projects.list).not.toHaveBeenCalled();
    });

    it('still reports a successful connect when the factory lookup fails', async () => {
      const projects = { get: vi.fn(), list: vi.fn().mockRejectedValue(new Error('db down')) };
      const { c, setDefaultFactory } = await connect(null, { projects });
      expect(setDefaultFactory).not.toHaveBeenCalled();
      expect(c.redirect).toHaveBeenCalledWith('http://localhost:5173/settings/connections?slack=connected');
    });
  });
});
