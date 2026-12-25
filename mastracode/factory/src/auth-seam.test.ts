import { MastraAuthWorkos } from '@mastra/auth-workos';
import { CompositeAuth } from '@mastra/core/server';
import type { IMastraAuthProvider } from '@mastra/core/server';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildAuthDisabledRoutes,
  buildAuthRoutes,
  createFactoryRouteAuth,
  getWorkOSProvider,
  isWorkOSAuth,
  mountFactoryAuth,
  factoryAuthTenant,
} from './auth.js';
import { handleServerError } from './server-error.js';

/**
 * Provider-seam behavior: the auth module operates on an explicitly-passed
 * provider (DI — an explicit provider is authoritative regardless of env) and
 * falls back to a WorkOS provider implied by the `WORKOS_*` env vars only when
 * the caller passes none. Public `/auth/*` routes are derived from the
 * provider's capabilities (SSO-shaped vs HTTP-handler-shaped).
 * Provider-specific behavior lives in the provider packages' own tests.
 */

// Mock @mastra/auth-workos so no real WorkOS client is constructed.
vi.mock('@mastra/auth-workos', () => ({
  MastraAuthWorkos: class {
    name = 'workos';
    authenticateToken = vi.fn(async () => null);
    authorizeUser = async () => true;
    isOutsidePinnedOrganization = vi.fn(() => false);
    getLoginUrl = vi.fn(() => 'https://workos.example/login');
    handleCallback = vi.fn();
  },
}));

const ORIGINAL_ENV = { ...process.env };

/** Minimal custom provider standing in for a non-WorkOS `IMastraAuthProvider`. */
function fakeProvider(overrides: Record<string, unknown> = {}): IMastraAuthProvider {
  return {
    name: 'fake',
    authenticateToken: vi.fn(async () => ({ id: 'user_fake', email: 'fake@example.com', organizationId: 'org_fake' })),
    authorizeUser: async () => true,
    ...overrides,
  } as unknown as IMastraAuthProvider;
}

/** SSO capability mixin (makes `isSSOProvider` true). */
function ssoCapability(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    getLoginUrl: vi.fn(async () => 'https://fake.example/login'),
    handleCallback: vi.fn(async () => ({ user: {}, tokens: { accessToken: 't' }, cookies: ['fake_session=abc'] })),
    getLogoutUrl: vi.fn(async () => 'https://fake.example/logout'),
    getClearSessionHeaders: vi.fn(() => ({ 'Set-Cookie': 'fake_session=; Path=/; Max-Age=0' })),
    ...overrides,
  };
}

/** HTTP-handler capability mixin (makes `isAuthHttpHandler` true). */
function httpHandlerCapability(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    handleAuthRequest: vi.fn(async () => new Response('handled', { status: 200 })),
    getClearSessionHeaders: vi.fn(() => ({ 'Set-Cookie': 'fake_session=; Path=/; Max-Age=0' })),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.WORKOS_API_KEY;
  delete process.env.WORKOS_CLIENT_ID;
  delete process.env.WORKOS_REDIRECT_URI;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('active provider resolution', () => {
  it('an explicit provider enables auth regardless of env', () => {
    const enabled = mountFactoryAuth(new Hono(), { provider: fakeProvider() });
    expect(enabled).toBe(true);
  });

  it('no provider and no WORKOS env vars disables auth', () => {
    const enabled = mountFactoryAuth(new Hono());
    expect(enabled).toBe(false);
  });

  it('falls back to env-implied WorkOS when no provider is passed (back-compat)', () => {
    process.env.WORKOS_API_KEY = 'sk_test';
    process.env.WORKOS_CLIENT_ID = 'client_test';
    const enabled = mountFactoryAuth(new Hono());
    expect(enabled).toBe(true);
  });

  it('a MastraAuthWorkos provider reports isWorkOSAuth and is exposed directly', () => {
    const provider = new MastraAuthWorkos({ redirectUri: 'http://localhost:4111/auth/callback' });
    expect(isWorkOSAuth(provider as unknown as IMastraAuthProvider)).toBe(true);
    expect(getWorkOSProvider(provider as unknown as IMastraAuthProvider)).toBe(provider);
  });

  it('getWorkOSProvider throws when the active provider is not WorkOS', () => {
    expect(() => getWorkOSProvider(fakeProvider())).toThrow(/not WorkOS/);
  });
});

describe('Factory route auth organization selection', () => {
  function buildRouteApp(provider: IMastraAuthProvider) {
    const app = new Hono();
    const auth = createFactoryRouteAuth(provider);
    app.onError(handleServerError);
    app.get('/web/projects', async c => {
      const user = await auth.ensureUser(c);
      if (!user) return c.json({ error: 'unauthorized' }, 401);
      return c.json(auth.tenant(c));
    });
    return app;
  }

  it('selects a requested bearer organization inside the custom route auth seam', async () => {
    const provider = fakeProvider({
      authenticateToken: vi.fn(async () => ({
        id: 'user_123',
        organizationId: 'org_1',
        memberOrgIds: ['org_1', 'org_2'],
      })),
    });

    const res = await buildRouteApp(provider).request('/web/projects', {
      headers: {
        Authorization: 'Bearer cli-token',
        'X-Mastra-Organization-Id': 'org_2',
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_2', userId: 'user_123' });
  });

  it('rejects an inaccessible bearer organization inside the custom route auth seam', async () => {
    const provider = fakeProvider({
      authenticateToken: vi.fn(async () => ({
        id: 'user_123',
        organizationId: 'org_1',
        memberOrgIds: ['org_1'],
      })),
    });

    const res = await buildRouteApp(provider).request('/web/projects', {
      headers: {
        Authorization: 'Bearer cli-token',
        'X-Mastra-Organization-Id': 'org_other',
      },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'organization_forbidden' });
  });

  it('ignores the organization header for cookie-authenticated custom routes', async () => {
    const provider = fakeProvider({
      authenticateToken: vi.fn(async () => ({ id: 'user_123', organizationId: 'org_cookie' })),
    });

    const res = await buildRouteApp(provider).request('/web/projects', {
      headers: { 'X-Mastra-Organization-Id': 'org_other' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_cookie', userId: 'user_123' });
  });

  it('refusing audience-bound bearers still lets logins without an audience in', async () => {
    const provider = fakeProvider();
    const app = new Hono();
    const auth = createFactoryRouteAuth(provider, { refuseAudienceBoundTokens: () => true });
    app.get('/web/projects', async c => c.json({ ok: Boolean(await auth.ensureUser(c)) }));
    const jwt = (claims: object) =>
      ['{"alg":"none"}', JSON.stringify({ sub: 'user_fake', ...claims }), 'sig']
        .map(part => Buffer.from(part).toString('base64url'))
        .join('.');
    const ok = async (token: string) =>
      (await (await app.request('/web/projects', { headers: { Authorization: `Bearer ${token}` } })).json()).ok;

    expect(await ok(jwt({}))).toBe(true);
    expect(await ok(jwt({ aud: 'https://other.example.com' }))).toBe(false);
  });
});

describe('mountFactoryAuth with an explicit custom provider', () => {
  function buildApp(provider: IMastraAuthProvider, publicUrl?: string) {
    const app = new Hono();
    const enabled = mountFactoryAuth(app, { provider, publicUrl });
    app.get('*', c => c.text('ok'));
    return { app, enabled };
  }

  it('derives hosted-login routes for an SSO-shaped provider', async () => {
    const { app, enabled } = buildApp(fakeProvider(ssoCapability()));
    expect(enabled).toBe(true);

    const res = await app.request('/auth/login?returnTo=/dashboard');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://fake.example/login');
  });

  it('blocks Mastra platform login on a custom domain before calling the provider', async () => {
    const getLoginUrl = vi.fn(async () => 'https://platform.mastra.ai/v1/auth/login');
    const provider = fakeProvider({ name: 'mastra-studio', ...ssoCapability({ getLoginUrl }) });
    const { app } = buildApp(provider, 'https://factory.acme.com');

    const res = await app.request('/auth/login?returnTo=/dashboard');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/signin?error=custom_domain_unsupported&returnTo=%2Fdashboard');
    expect(getLoginUrl).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('allows Mastra platform login on a Mastra-hosted domain', async () => {
    const getLoginUrl = vi.fn(async () => 'https://platform.mastra.ai/v1/auth/login');
    const provider = fakeProvider({ name: 'mastra-studio', ...ssoCapability({ getLoginUrl }) });
    const { app } = buildApp(provider, 'https://acme.factory.mastra.cloud');

    const res = await app.request('/auth/login');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://platform.mastra.ai/v1/auth/login');
    expect(getLoginUrl).toHaveBeenCalledOnce();
  });

  it('allows a non-platform provider on a custom domain', async () => {
    const getLoginUrl = vi.fn(async () => 'https://fake.example/login');
    const provider = fakeProvider(ssoCapability({ getLoginUrl }));
    const { app } = buildApp(provider, 'https://factory.acme.com');

    const res = await app.request('/auth/login');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://fake.example/login');
    expect(getLoginUrl).toHaveBeenCalledOnce();
  });

  it('reports unsupported custom-domain platform auth from /auth/me', async () => {
    const provider = fakeProvider({
      name: 'mastra-studio',
      authenticateToken: vi.fn(async () => null),
      ...ssoCapability(),
    });
    const { app } = buildApp(provider, 'https://factory.acme.com');

    const res = await app.request('/auth/me');

    expect(await res.json()).toEqual({
      authenticated: false,
      user: null,
      provider: 'mastra-studio',
      customDomainUnsupported: true,
    });
  });

  it('does not report custom-domain blocking for another provider', async () => {
    const provider = fakeProvider({ authenticateToken: vi.fn(async () => null), ...ssoCapability() });
    const { app } = buildApp(provider, 'https://factory.acme.com');

    const res = await app.request('/auth/me');

    expect(await res.json()).toEqual({ authenticated: false, user: null, provider: 'fake' });
  });

  it('proxies /auth/api/* to an HTTP-handler-shaped provider', async () => {
    const provider = fakeProvider(httpHandlerCapability());
    const { app } = buildApp(provider);

    const res = await app.request('/auth/api/sign-in/email', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('handled');
  });

  it('redirects /auth/login to the SPA form for a handler-shaped (non-SSO) provider', async () => {
    const { app } = buildApp(fakeProvider(httpHandlerCapability()));

    const res = await app.request('/auth/login?returnTo=/chat');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/signin?returnTo=%2Fchat');
  });

  it.each([
    ['WorkOS', (workos: IMastraAuthProvider) => workos],
    ['WorkOS inside CompositeAuth', (workos: IMastraAuthProvider) => new CompositeAuth([workos as never])],
  ])('with %s, tells a non-member of the pinned organization why they cannot sign in', async (_name, wrap) => {
    const workos = new MastraAuthWorkos();
    const app = new Hono();
    mountFactoryAuth(app, { provider: wrap(workos as unknown as IMastraAuthProvider) });
    const signInParams = async () => {
      const res = await app.request('/chat?tab=1', { headers: { Accept: 'text/html' } });
      return Object.fromEntries(new URL(res.headers.get('location')!, 'http://localhost').searchParams);
    };

    expect(await signInParams()).toEqual({ returnTo: '/chat?tab=1' });
    vi.mocked(workos.isOutsidePinnedOrganization).mockReturnValue(true);
    expect(await signInParams()).toEqual({
      returnTo: '/chat?tab=1',
      error: 'access_denied',
      error_description: "Your account isn't an active member of this Factory's organization.",
    });
  });

  it.each([
    ['WorkOS', (workos: MastraAuthWorkos) => workos],
    ['WorkOS in a CompositeAuth', (workos: MastraAuthWorkos) => new CompositeAuth([workos as never])],
  ])('with %s pinned, admits a member whose token was issued for another organization', async (_name, wrap) => {
    const workos = Object.assign(new MastraAuthWorkos(), { pinnedOrganizationId: 'org_pinned' });
    vi.mocked(workos.authenticateToken).mockResolvedValue({
      workosId: 'user_1',
      organizationId: 'org_pinned',
      memberships: [{ organizationId: 'org_pinned', role: { slug: 'member' } }],
    } as never);
    const app = new Hono();
    mountFactoryAuth(app, { provider: wrap(workos) as unknown as IMastraAuthProvider });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c)));
    const claims = Buffer.from(JSON.stringify({ sub: 'user_1', org_id: 'org_other' })).toString('base64url');
    const whoami = (headers: Record<string, string> = {}) =>
      app.request('/web/whoami', {
        headers: { Accept: 'application/json', Authorization: `Bearer h.${claims}.s`, ...headers },
      });

    const res = await whoami();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_pinned', userId: 'user_1' });
    // Asking for another organization outright is still refused.
    expect((await whoami({ 'X-Mastra-Organization-Id': 'org_other' })).status).toBe(403);
  });

  it('gates protected routes through provider.authenticateToken and stashes the tenant', async () => {
    const provider = fakeProvider();
    const app = new Hono();
    mountFactoryAuth(app, { provider });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c) ?? { tenant: null }));

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_fake', userId: 'user_fake' });
    expect(provider.authenticateToken).toHaveBeenCalledOnce();
  });

  it('bootstraps a no-org user through IOrganizationsProvider.ensureOrganization', async () => {
    const ensureOrganization = vi.fn(async () => 'org_boot');
    const provider = fakeProvider({
      authenticateToken: vi.fn(async () => ({ id: 'user_solo', email: 'solo@example.com' })),
      ensureOrganization,
      isOrganizationAdmin: vi.fn(async () => false),
    });
    const app = new Hono();
    mountFactoryAuth(app, { provider });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c) ?? { tenant: null }));

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(await res.json()).toEqual({ orgId: 'org_boot', userId: 'user_solo' });
    expect(ensureOrganization).toHaveBeenCalledWith('user_solo');
  });

  it('returns 401 for unauthenticated API calls (provider returns null)', async () => {
    const { app } = buildApp(fakeProvider({ authenticateToken: vi.fn(async () => null) }));
    const res = await app.request('/web/projects', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(401);
  });

  it('serves the provider-neutral /auth/me from the provider session', async () => {
    const { app } = buildApp(fakeProvider());
    const res = await app.request('/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authenticated: true,
      telemetryEnabled: false,
      user: { userId: 'user_fake', email: 'fake@example.com', organizationId: 'org_fake', access: 'write' },
      provider: 'fake',
    });
  });

  it('/auth/me surfaces signUpDisabled when a credentials provider disables sign-up', async () => {
    const { app } = buildApp(
      fakeProvider({
        authenticateToken: vi.fn(async () => null),
        signIn: vi.fn(),
        isSignUpEnabled: () => false,
      }),
    );
    const res = await app.request('/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authenticated: false,
      user: null,
      provider: 'fake',
      signUpDisabled: true,
    });
  });

  it('SSO callback also expires legacy session cookies (SP-5)', async () => {
    const legacy = ['wos-session=; Path=/; Max-Age=0; Secure; Domain=.mastra.cloud'];
    const provider = fakeProvider(ssoCapability({ getLegacySessionClearCookies: vi.fn(() => legacy) }));
    const { app } = buildApp(provider);

    const res = await app.request('/auth/callback?code=abc');

    expect(res.headers.getSetCookie()).toEqual(expect.arrayContaining(['fake_session=abc', ...legacy]));
  });

  it('SSO logout also expires legacy session cookies (SP-5)', async () => {
    const legacy = ['wos-session=; Path=/; Max-Age=0; Secure; Domain=.mastra.cloud'];
    const provider = fakeProvider(ssoCapability({ getLegacySessionClearCookies: vi.fn(() => legacy) }));
    const { app } = buildApp(provider);

    const res = await app.request('/auth/logout');

    expect(res.headers.getSetCookie()).toEqual(expect.arrayContaining(['fake_session=; Path=/; Max-Age=0', ...legacy]));
  });

  it('logout for a handler-shaped provider revokes the session and clears the cookie', async () => {
    const handleAuthRequest = vi.fn(
      async () => new Response(null, { status: 200, headers: { 'Set-Cookie': 'fake_session=revoked; Max-Age=0' } }),
    );
    const { app } = buildApp(fakeProvider(httpHandlerCapability({ handleAuthRequest })));

    const res = await app.request('/auth/logout');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    const revoked = handleAuthRequest.mock.calls[0]![0] as Request;
    expect(revoked.method).toBe('POST');
    expect(new URL(revoked.url).pathname).toBe('/auth/api/sign-out');
  });
});

describe('Factory route auth admin checks', () => {
  async function isAdmin(user: Record<string, unknown>, providerSaysAdmin = true, organizationId = 'org_1') {
    const providerIsAdmin = vi.fn(async () => providerSaysAdmin);
    const provider = fakeProvider({
      authenticateToken: vi.fn(async () => user),
      ensureOrganization: vi.fn(async () => 'org_1'),
      isOrganizationAdmin: providerIsAdmin,
    });
    const auth = createFactoryRouteAuth(provider);
    const app = new Hono();
    app.get('/web/admin', async c => c.json({ admin: await auth.isOrganizationAdmin(c, organizationId) }));
    const res = await app.request('/web/admin', { headers: { Authorization: 'Bearer t' } });
    return {
      admin: ((await res.json()) as { admin: boolean }).admin,
      askedProvider: providerIsAdmin.mock.calls.length > 0,
    };
  }

  it('makes a factory:manage key an admin and no other key, without asking the provider', async () => {
    const key = (permissions: string[], role = 'member') => ({
      id: 'key_1',
      organizationId: 'org_1',
      role,
      apiKey: { id: 'key_1', scope: { permissions } },
    });
    expect(await isAdmin(key(['factory:manage']), false)).toEqual({ admin: true, askedProvider: false });
    expect(await isAdmin(key(['factory:write'], 'admin'))).toEqual({ admin: false, askedProvider: false });
    expect(await isAdmin(key(['factory:read'], 'admin'))).toEqual({ admin: false, askedProvider: false });
  });

  it("decides a person by the role their sign-in reports, and doesn't ask the provider again", async () => {
    const person = (role: string) => ({ id: 'user_1', organizationId: 'org_1', role });
    expect(await isAdmin(person('owner'), false)).toEqual({ admin: true, askedProvider: false });
    expect(await isAdmin(person('admin'), false)).toEqual({ admin: true, askedProvider: false });
    expect(await isAdmin(person('member'))).toEqual({ admin: false, askedProvider: false });
    expect(await isAdmin(person('viewer'))).toEqual({ admin: false, askedProvider: false });
  });

  it('lets a provider that reports no roles say who is an admin, in the org the caller acts in only', async () => {
    const person = { id: 'user_1', organizationId: 'org_1' };
    expect(await isAdmin(person, true)).toEqual({ admin: true, askedProvider: true });
    expect(await isAdmin(person, false)).toEqual({ admin: false, askedProvider: true });
    expect((await isAdmin(person, true, 'org_2')).admin).toBe(false);
  });
});

describe('buildAuthRoutes', () => {
  it('derives SSO routes plus /auth/me as unauthenticated apiRoutes', () => {
    const routes = buildAuthRoutes(fakeProvider(ssoCapability()));
    const paths = routes.map(r => r.path);
    expect(paths).toEqual(['/auth/login', '/auth/callback', '/auth/logout', '/auth/me']);
    expect(routes.every(r => r.requiresAuth === false)).toBe(true);
  });

  it('derives handler routes plus /auth/me for an HTTP-handler-shaped provider', () => {
    const routes = buildAuthRoutes(fakeProvider(httpHandlerCapability()));
    const paths = routes.map(r => r.path);
    expect(paths).toEqual(['/auth/api/*', '/auth/login', '/auth/logout', '/auth/me']);
    expect(routes.every(r => r.requiresAuth === false)).toBe(true);
  });

  it('a bare provider still gets /auth/me', () => {
    const routes = buildAuthRoutes(fakeProvider());
    expect(routes.map(r => r.path)).toEqual(['/auth/me']);
  });
});

describe('buildAuthDisabledRoutes', () => {
  it('registers only an unauthenticated GET /auth/me', () => {
    const routes = buildAuthDisabledRoutes();
    expect(routes.map(r => [r.method, r.path, r.requiresAuth])).toEqual([['GET', '/auth/me', false]]);
  });

  it('answers /auth/me with 404 JSON so the UI reads auth as disabled', async () => {
    const [route] = buildAuthDisabledRoutes();
    if (!route || !('handler' in route)) throw new Error('Missing /auth/me route');
    const app = new Hono();
    app.get(route.path, c => route.handler(c as never, async () => {}));

    const res = await app.request('/auth/me');

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ authEnabled: false, authenticated: false });
  });
});
