import { MastraAuthStudio } from '@mastra/auth-studio';
import { MASTRA_MESSAGE_AUTHOR_KEY, RequestContext } from '@mastra/core/request-context';
import type { IMastraAuthProvider } from '@mastra/core/server';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FACTORY_INTERACTIVE_KEY,
  createFactoryInteractiveMarker,
  ensureFactoryAuthUser,
  factoryUserOrgId,
  getFactoryAuthOrgId,
  getFactoryAuthUser,
  getFactoryAuthUserId,
  mountFactoryAuth,
  factoryAuthTenant,
} from './auth.js';

// Mock @mastra/auth-workos so the tests exercise the gating/routing logic in
// this module without constructing a real WorkOS client. `authenticateToken`'s
// behavior is swapped per-test via `mockAuthenticate`.
const mockAuthenticate = vi.fn();
const mockGetLoginUrl = vi.fn((_redirectUri: string, _state: string) => 'https://workos.example/login');
const mockHandleCallback = vi.fn(async () => ({ user: { email: 'a@b.com' }, cookies: ['wos_session=sealed; Path=/'] }));
const mockGetLogoutUrl = vi.fn(async () => 'https://workos.example/logout');
const mockGetClearSessionHeaders = vi.fn(() => ({ 'Set-Cookie': 'wos_session=; Path=/; HttpOnly; Max-Age=0' }));
// Personal-org bootstrap (IOrganizationsProvider). The WorkOS-specific
// bootstrap mechanics live in @mastra/auth-workos and are covered there; here
// the mock models "no org → org_new", a personal org the user administers.
const mockEnsureOrganization = vi.fn(async (_userId: string) => 'org_new');
const mockIsOrganizationAdmin = vi.fn(async (organizationId: string, _userId: string) => organizationId === 'org_new');
const mockConsumePendingResponseHeaders = vi.fn((_req: Request): Record<string, string> | undefined => undefined);

vi.mock('@mastra/auth-workos', () => ({
  MastraAuthWorkos: class {
    name = 'workos';
    getLoginUrl = mockGetLoginUrl;
    handleCallback = mockHandleCallback;
    // The Factory's WorkOS always fetches memberships, so a fixture that names
    // no role or memberships is a member of each org it belongs to.
    authenticateToken = async (...args: unknown[]) => {
      const user = await mockAuthenticate(...args);
      if (!user || typeof user !== 'object' || 'memberships' in user || 'role' in user || 'session' in user)
        return user;
      const { organizationId, memberOrgIds } = user as { organizationId?: string; memberOrgIds?: string[] };
      const orgIds = [...new Set([organizationId, ...(memberOrgIds ?? [])].filter(Boolean))] as string[];
      return { ...user, memberships: orgIds.map(orgId => ({ organizationId: orgId, role: { slug: 'member' } })) };
    };
    authorizeUser = async () => true;
    getLogoutUrl = mockGetLogoutUrl;
    getClearSessionHeaders = mockGetClearSessionHeaders;
    ensureOrganization = mockEnsureOrganization;
    isOrganizationAdmin = mockIsOrganizationAdmin;
    consumePendingResponseHeaders = mockConsumePendingResponseHeaders;
  },
}));

const ORIGINAL_ENV = { ...process.env };

function enableEnv() {
  process.env.WORKOS_API_KEY = 'sk_test';
  process.env.WORKOS_CLIENT_ID = 'client_test';
}

function disableEnv() {
  delete process.env.WORKOS_API_KEY;
  delete process.env.WORKOS_CLIENT_ID;
  delete process.env.WORKOS_REDIRECT_URI;
}

beforeEach(() => {
  vi.clearAllMocks();
  disableEnv();
  // Restore default mock behavior after clearAllMocks wipes it.
  mockGetLoginUrl.mockReturnValue('https://workos.example/login');
  mockHandleCallback.mockResolvedValue({ user: { email: 'a@b.com' }, cookies: ['wos_session=sealed; Path=/'] });
  mockGetLogoutUrl.mockResolvedValue('https://workos.example/logout');
  mockGetClearSessionHeaders.mockReturnValue({ 'Set-Cookie': 'wos_session=; Path=/; HttpOnly; Max-Age=0' });
  mockEnsureOrganization.mockResolvedValue('org_new');
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

/** Build a gated app where the protected catch-all returns 200 "ok". */
function buildApp() {
  const app = new Hono();
  const enabled = mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
  app.get('*', c => c.text('ok'));
  app.post('*', c => c.text('ok'));
  return { app, enabled };
}

describe('env-implied WorkOS fallback', () => {
  it('leaves auth disabled when env vars are missing', () => {
    expect(mountFactoryAuth(new Hono())).toBe(false);
  });

  it('leaves auth disabled when only one env var is set', () => {
    process.env.WORKOS_API_KEY = 'sk_test';
    expect(mountFactoryAuth(new Hono())).toBe(false);
  });

  it('enables auth when both env vars are set', () => {
    enableEnv();
    expect(mountFactoryAuth(new Hono())).toBe(true);
  });
});

describe('ensureFactoryAuthUser on ungated (requiresAuth: false) routes', () => {
  async function buildUngatedApp() {
    const { MastraAuthWorkos } = await import('@mastra/auth-workos');
    const provider = new (MastraAuthWorkos as unknown as new () => IMastraAuthProvider)();
    const app = new Hono();
    app.get('/web/thing', async c => {
      const user = await ensureFactoryAuthUser(provider, c);
      return user ? c.json({ ok: true }) : c.json({ error: 'unauthorized' }, 401);
    });
    return app;
  }

  it('forwards a renewed session cookie on the handler response', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_1', email: 'a@b.com', organizationId: 'org_1' });
    mockConsumePendingResponseHeaders.mockReturnValue({ 'Set-Cookie': 'wos-session=v2; Path=/; Max-Age=1209600' });
    const app = await buildUngatedApp();

    const res = await app.request('/web/thing', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBe('wos-session=v2; Path=/; Max-Age=1209600');
  });

  it('still authenticates when forwarding headers throws', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_1', email: 'a@b.com', organizationId: 'org_1' });
    mockConsumePendingResponseHeaders.mockImplementation(() => {
      throw new Error('boom');
    });
    const app = await buildUngatedApp();

    const res = await app.request('/web/thing', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
  });
});

describe('mountFactoryAuth (disabled)', () => {
  it('is a no-op and leaves routes ungated', async () => {
    const { app, enabled } = buildApp();
    expect(enabled).toBe(false);

    const res = await app.request('/api/anything', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});

describe('mountFactoryAuth gate (enabled)', () => {
  beforeEach(enableEnv);

  it('forwards a renewed session cookie from the provider on authenticated requests', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_1', email: 'a@b.com', organizationId: 'org_1' });
    mockConsumePendingResponseHeaders.mockReturnValue({ 'Set-Cookie': 'wos-session=v2; Path=/; Max-Age=1209600' });
    const { app } = buildApp();

    const res = await app.request('/api/agents', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBe('wos-session=v2; Path=/; Max-Age=1209600');
    expect(mockConsumePendingResponseHeaders).toHaveBeenCalledWith(expect.any(Request));
  });

  it('still serves authenticated requests when forwarding headers throws', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_1', email: 'a@b.com', organizationId: 'org_1' });
    mockConsumePendingResponseHeaders.mockImplementation(() => {
      throw new Error('boom');
    });
    const { app } = buildApp();

    const res = await app.request('/api/agents', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
  });

  it('redirects unauthenticated HTML navigation to /signin with returnTo', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/some/page', { headers: { Accept: 'text/html' } });
    expect(res.status).toBe(302);
    const location = res.headers.get('location') ?? '';
    expect(location.startsWith('/signin?returnTo=')).toBe(true);
    expect(decodeURIComponent(location.split('returnTo=')[1]!)).toBe('/some/page');
  });

  it('lets unauthenticated HTML navigation reach /signin so the SPA can render the sign-in page', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/signin?returnTo=%2Fchat', { headers: { Accept: 'text/html' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('forwards the platform deploy-auth /login landing to /signin with its query intact', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/login?error=access_denied&error_description=You%20do%20not%20have%20access', {
      headers: { Accept: 'text/html' },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      '/signin?error=access_denied&error_description=You%20do%20not%20have%20access',
    );
  });

  it('lets unauthenticated requests fetch static assets and metadata needed by the sign-in page', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    for (const path of [
      '/assets/app.js',
      '/manifest.webmanifest',
      '/mastra.svg',
      '/pwa-192.png',
      '/pwa-512.png',
      '/apple-touch-icon.png',
      '/favicon-session-initializing.svg',
      '/favicon-session-working.svg',
      '/favicon-session-awaiting.svg',
      '/favicon-session-error.svg',
    ]) {
      const res = await app.request(path, { headers: { Accept: '*/*' } });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');
    }
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });

  it('keeps auth on other /favicon-session- paths and on non-GET favicon requests', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const unknownAsset = await app.request('/favicon-session-admin/config.json', { headers: { Accept: '*/*' } });
    expect(unknownAsset.status).toBe(401);

    const written = await app.request('/favicon-session-working.svg', {
      method: 'POST',
      headers: { Accept: '*/*' },
    });
    expect(written.status).toBe(401);
  });

  it('returns 401 JSON for unauthenticated /api requests', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/web/projects', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('lets unauthenticated GitHub webhook deliveries reach the route handler', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/web/github/webhook', { method: 'POST', headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });

  it('lets unauthenticated GitLab webhook deliveries reach the token-verifying route handler', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/web/gitlab/webhook', { method: 'POST', headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });

  it.each(['/web/github/webhook', '/web/gitlab/webhook'])(
    'does not bypass auth for non-POST webhook request %s',
    async path => {
      mockAuthenticate.mockResolvedValue(null);
      const { app } = buildApp();

      const res = await app.request(path, { method: 'GET', headers: { Accept: 'application/json' } });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    },
  );

  it('lets unauthenticated channel webhook deliveries reach the route handler', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/api/agent-controllers/mastra-code/channels/slack/webhook', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });

  it('passes channel webhooks through for any controller id', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/api/agent-controllers/some-other-controller/channels/slack/webhook', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });

  it('does not extend the webhook pass to platforms that are not allowlisted', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    // The pass exists because the Slack adapter verifies request signatures. A
    // platform that has not been vetted for that must not inherit it.
    const res = await app.request('/api/agent-controllers/mastra-code/channels/discord/webhook', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it.each([
    ['GET', '/connect/slack', 200],
    ['GET', '/connect/slack/oidc/callback?state=s&code=c', 200],
    ['GET', '/connect/discord', 200],
    ['GET', '/connect/discord/oidc/callback?state=s&code=c', 200],
    ['POST', '/connect/discord', 401],
    ['GET', '/connect/discords', 401],
    ['GET', '/connect/discord-admin/oidc/start', 401],
    ['GET', '/connect/Discord', 401],
    ['GET', '/x/connect/discord', 401],
    ['GET', '/connect/other', 401],
  ])('answers %s %s signed out with %i', async (method, path, status) => {
    mockAuthenticate.mockResolvedValue(null);
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.all('*', c => c.text('ok'));

    const res = await app.request(path, { method, headers: { Accept: 'application/json' } });
    expect(res.status).toBe(status);
  });

  it('does not bypass auth for non-POST channel webhook requests', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/api/agent-controllers/mastra-code/channels/slack/webhook', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('does not bypass auth for other agent-controller API paths', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/api/agent-controllers/mastra-code/sessions', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('returns 401 for unauthenticated non-HTML navigation (XHR)', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();

    const res = await app.request('/some/page', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(401);
  });

  it('passes through when the provider authenticates', async () => {
    mockAuthenticate.mockResolvedValue({ workosId: 'user_ok', email: 'user@example.com', name: 'User' });
    const { app } = buildApp();

    const res = await app.request('/web/projects', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('treats a provider result without a stable user id as unauthenticated', async () => {
    // Downstream tenancy scopes rows by user id; a session that cannot yield
    // one must not pass the gate.
    mockAuthenticate.mockResolvedValue({ email: 'user@example.com', name: 'User' });
    const { app } = buildApp();

    const res = await app.request('/web/projects', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(401);
  });

  it('treats a thrown provider error as unauthenticated', async () => {
    mockAuthenticate.mockRejectedValue(new Error('boom'));
    const { app } = buildApp();

    const res = await app.request('/web/projects', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(401);
  });

  it('stashes flat-provider avatar URLs on the context for downstream routes', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_123',
      email: 'user@example.com',
      name: 'User',
      avatarUrl: 'https://avatars.example/user.png',
    });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => {
      const user = getFactoryAuthUser(c);
      return c.json({ userId: getFactoryAuthUserId(user), avatarUrl: user?.avatarUrl });
    });

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: 'user_123', avatarUrl: 'https://avatars.example/user.png' });
  });

  it('stashes session-provider avatar URLs on the context for downstream routes', async () => {
    mockAuthenticate.mockResolvedValue({
      session: { activeOrganizationId: 'org_123' },
      user: {
        id: 'user_123',
        email: 'user@example.com',
        name: 'User',
        avatarUrl: 'https://avatars.example/user.png',
      },
    });
    // Session-shaped users come from a custom provider (better-auth), which reports no roles.
    const { MastraAuthWorkos } = await import('@mastra/auth-workos');
    const provider = { ...new (MastraAuthWorkos as unknown as new () => IMastraAuthProvider)() };
    const app = new Hono();
    mountFactoryAuth(app, { provider: provider as IMastraAuthProvider });
    app.get('/web/whoami', c => {
      const user = getFactoryAuthUser(c);
      return c.json({
        userId: getFactoryAuthUserId(user),
        organizationId: getFactoryAuthOrgId(user),
        avatarUrl: user?.avatarUrl,
      });
    });

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: 'user_123',
      organizationId: 'org_123',
      avatarUrl: 'https://avatars.example/user.png',
    });
  });

  it('names the signed-in user as the author of messages sent on this request', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_123',
      email: 'user@example.com',
      avatarUrl: 'https://avatars.example/user.png',
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('requestContext' as never, new RequestContext() as never);
      await next();
    });
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c =>
      c.json((c.get('requestContext' as never) as RequestContext).get(MASTRA_MESSAGE_AUTHOR_KEY)),
    );

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: 'user_123',
      name: 'user@example.com',
      avatarUrl: 'https://avatars.example/user.png',
    });
  });

  it('marks requests a signed-in person makes as interactive, and signature-verified webhooks as not', async () => {
    mockAuthenticate.mockImplementation(async (token: string | undefined) =>
      token ? { workosId: 'user_123', organizationId: 'org_123' } : null,
    );
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('requestContext' as never, new RequestContext() as never);
      await next();
    });
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    const interactive = (c: { get(key: never): unknown }) =>
      (c.get('requestContext' as never) as RequestContext).get(FACTORY_INTERACTIVE_KEY) === true;
    app.get('/web/whoami', c => c.json({ interactive: interactive(c) }));
    app.post('/web/github/webhook', c => c.json({ interactive: interactive(c) }));

    const signedIn = await app.request('/web/whoami', {
      headers: { Accept: 'application/json', Authorization: 'Bearer cli-token' },
    });
    expect(await signedIn.json()).toEqual({ interactive: true });

    const webhook = await app.request('/web/github/webhook', { method: 'POST' });
    expect(await webhook.json()).toEqual({ interactive: false });
  });

  it('marks every request interactive when auth is disabled', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('requestContext' as never, new RequestContext() as never);
      await next();
    });
    app.use('*', createFactoryInteractiveMarker());
    app.get('/web/whoami', c =>
      c.json({
        interactive: (c.get('requestContext' as never) as RequestContext).get(FACTORY_INTERACTIVE_KEY) === true,
      }),
    );
    const res = await app.request('/web/whoami');
    expect(await res.json()).toEqual({ interactive: true });
  });

  it('selects a requested bearer organization proven by provider memberships', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_123',
      memberships: [
        { id: 'membership_1', organizationId: 'org_1', role: { slug: 'member' } },
        { id: 'membership_2', organizationId: 'org_2', role: { slug: 'member' } },
      ],
    });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c)));

    const res = await app.request('/web/whoami', {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer cli-token',
        'X-Mastra-Organization-Id': 'org_2',
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_2', userId: 'user_123' });
    expect(mockEnsureOrganization).not.toHaveBeenCalled();
  });

  it('selects a requested bearer organization proven by Studio membership ids', async () => {
    mockAuthenticate.mockResolvedValue({
      id: 'user_123',
      organizationId: 'org_1',
      memberOrgIds: ['org_1', 'org_2'],
    });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c)));

    const res = await app.request('/web/whoami', {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer cli-token',
        'X-Mastra-Organization-Id': 'org_2',
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_2', userId: 'user_123' });
    expect(mockEnsureOrganization).not.toHaveBeenCalled();
  });

  const jwtWithOrg = (orgId: string) =>
    `h.${Buffer.from(JSON.stringify({ sub: 'user_123', org_id: orgId })).toString('base64url')}.s`;

  it('selects the bearer token org_id claim when the user is a member', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_123', organizationId: 'org_1', memberOrgIds: ['org_1', 'org_2'] });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c)));

    const res = await app.request('/web/whoami', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${jwtWithOrg('org_2')}` },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_2', userId: 'user_123' });
  });

  it('rejects a bearer token org_id claim the user is not a member of instead of using the default org', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_123', organizationId: 'org_1', memberOrgIds: ['org_1'] });
    const { app } = buildApp();

    const res = await app.request('/web/projects', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${jwtWithOrg('org_other')}` },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'organization_forbidden' });
    expect(mockEnsureOrganization).not.toHaveBeenCalled();
  });

  it('lets an explicit organization header win over the token org_id claim', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_123', organizationId: 'org_1', memberOrgIds: ['org_1', 'org_2'] });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c)));

    const res = await app.request('/web/whoami', {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${jwtWithOrg('org_2')}`,
        'X-Mastra-Organization-Id': 'org_1',
      },
    });

    expect(await res.json()).toEqual({ orgId: 'org_1', userId: 'user_123' });
  });

  it('rejects a requested bearer organization not present in provider memberships', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_123',
      memberships: [{ id: 'membership_1', organizationId: 'org_1' }],
    });
    const { app } = buildApp();

    const res = await app.request('/web/projects', {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer cli-token',
        'X-Mastra-Organization-Id': 'org_other',
      },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'organization_forbidden' });
    expect(mockEnsureOrganization).not.toHaveBeenCalled();
  });

  it('does not let an organization header change cookie-authenticated tenancy', async () => {
    mockAuthenticate.mockResolvedValue({ workosId: 'user_123', organizationId: 'org_cookie' });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c)));

    const res = await app.request('/web/whoami', {
      headers: { Accept: 'application/json', 'X-Mastra-Organization-Id': 'org_other' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_cookie', userId: 'user_123' });
  });
});

describe('mountFactoryAuth gate: read-only callers', () => {
  beforeEach(enableEnv);

  const json = { Accept: 'application/json' };

  it('lets a viewer look but refuses their changes', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_v',
      organizationId: 'org_1',
      memberships: [{ organizationId: 'org_1', role: { slug: 'viewer' } }],
    });
    const { app } = buildApp();

    expect((await app.request('/web/factory/projects/p1/work-items', { headers: json })).status).toBe(200);
    const write = await app.request('/web/factory/projects/p1/work-items', { method: 'POST', headers: json });
    expect(write.status).toBe(403);
    expect(await write.json()).toMatchObject({ error: 'read_only' });
    const message = await app.request('/api/agent-controller/factory/sessions/s1/messages', {
      method: 'POST',
      headers: json,
    });
    expect(message.status).toBe(403);
    // Watching a session and clearing their own inbox aren't changes.
    expect(
      (await app.request('/api/agent-controller/factory/sessions', { method: 'POST', headers: json })).status,
    ).toBe(200);
    expect(
      (await app.request('/web/factory/projects/p1/attention/read-all', { method: 'POST', headers: json })).status,
    ).toBe(200);
  });

  it('judges a viewer by their role in the org they act in', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_v',
      organizationId: 'org_1',
      memberships: [
        { organizationId: 'org_1', role: { slug: 'viewer' } },
        { organizationId: 'org_2', role: { slug: 'member' } },
      ],
    });
    const { app } = buildApp();

    const inOrg1 = await app.request('/web/factory/projects/p1/work-items', {
      method: 'POST',
      headers: { ...json, Authorization: 'Bearer t' },
    });
    expect(inOrg1.status).toBe(403);
    const inOrg2 = await app.request('/web/factory/projects/p1/work-items', {
      method: 'POST',
      headers: { ...json, Authorization: 'Bearer t', 'X-Mastra-Organization-Id': 'org_2' },
    });
    expect(inOrg2.status).toBe(200);
  });

  it('holds a scoped Platform key to its permissions', async () => {
    const { app } = buildApp();
    const key = (permissions: string[]) =>
      mockAuthenticate.mockResolvedValue({
        id: 'api_key_1',
        organizationId: 'org_1',
        role: 'member',
        apiKey: { id: 'api_key_1', scope: { permissions } },
      });

    key(['factory:read']);
    expect((await app.request('/web/factory/projects/p1/work-items', { headers: json })).status).toBe(200);
    expect((await app.request('/web/factory/projects/p1/work-items', { method: 'POST', headers: json })).status).toBe(
      403,
    );

    key(['factory:write']);
    expect((await app.request('/web/factory/projects/p1/work-items', { method: 'POST', headers: json })).status).toBe(
      200,
    );

    // Org-wide permissions, and keys for other parts of the Platform, don't reach the Factory.
    for (const permissions of [['org:read'], ['org:write'], ['agents:read']]) {
      key(permissions);
      const refused = await app.request('/web/factory/projects/p1/work-items', { headers: json });
      expect(refused.status, permissions.join()).toBe(403);
      expect(await refused.json()).toEqual({ error: 'forbidden' });
    }
  });

  it('lets an unscoped key work in the Factory like a member, but never change its settings', async () => {
    const { app } = buildApp();
    // The Platform reports every unscoped org key as a member; its role here can't lift it to admin.
    mockAuthenticate.mockResolvedValue({
      id: 'api_key_1',
      organizationId: 'org_1',
      role: 'owner',
      apiKey: { id: 'api_key_1', scope: null },
    });
    expect((await app.request('/web/factory/projects/p1/work-items', { method: 'POST', headers: json })).status).toBe(
      200,
    );
    const settings = await app.request('/web/factory/projects/p1', { method: 'PATCH', headers: json });
    expect(settings.status).toBe(403);
    expect(await settings.json()).toMatchObject({ error: 'organization_admin_required' });
  });

  it('tells the SPA a viewer is read-only', async () => {
    mockAuthenticate.mockResolvedValue({ id: 'user_v', organizationId: 'org_1', role: 'viewer' });
    const { app } = buildApp();
    const res = await app.request('/auth/me');
    expect((await res.json()).user.access).toBe('read');
  });

  it('refuses /auth/me to a key granting no Factory access, and reports access in the org asked for', async () => {
    const { app } = buildApp();
    mockAuthenticate.mockResolvedValue({
      id: 'api_key_1',
      organizationId: 'org_1',
      role: 'admin',
      apiKey: { id: 'api_key_1', scope: { permissions: ['agents:read'] } },
    });
    const refused = await app.request('/auth/me', { headers: { Authorization: 'Bearer t' } });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'forbidden' });

    // The Platform reports a role for the org signed in on only; elsewhere it can't say, so there's no access.
    mockAuthenticate.mockResolvedValue({
      id: 'user_x',
      organizationId: 'org_1',
      memberOrgIds: ['org_1', 'org_2'],
      role: 'member',
    });
    const me = (org: string) =>
      app.request('/auth/me', { headers: { Authorization: 'Bearer t', 'X-Mastra-Organization-Id': org } });
    expect((await (await me('org_1')).json()).user.access).toBe('write');
    const elsewhere = await me('org_2');
    expect(elsewhere.status).toBe(403);
    expect(await elsewhere.json()).toEqual({ error: 'forbidden' });
    expect((await me('org_other')).status).toBe(403);
  });
});

describe('mountFactoryAuth gate: Platform sign-ins', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A Factory pinned to `org_pinned`, signed in from a session on the user's home org. */
  function pinnedFactory(orgs: () => Response) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        // The browser session and a bearer token both sign the user in.
        if (url.endsWith('/auth/me') || url.endsWith('/auth/verify')) {
          return Response.json({
            user: { id: 'user_p', email: 'p@example.com', firstName: 'P', lastName: 'P' },
            organizationId: 'org_home',
            role: 'admin',
            memberOrgIds: ['org_home', 'org_pinned'],
          });
        }
        if (url.endsWith('/auth/orgs')) return orgs();
        return new Response(null, { status: 404 });
      }),
    );
    const app = new Hono();
    mountFactoryAuth(app, {
      provider: new MastraAuthStudio({ sharedApiUrl: 'http://localhost:3010/v1', organizationId: 'org_pinned' }),
    });
    app.get('/web/factory/projects/p1/work-items', c => c.json({ ok: true }));
    app.post('/web/factory/projects/p1/work-items', c => c.json({ ok: true }));
    const request = (method: string, headers: Record<string, string> = {}) =>
      app.request('/web/factory/projects/p1/work-items', {
        method,
        headers: { Accept: 'application/json', Cookie: 'wos-session=sealed; __Host-wos-session=sealed', ...headers },
      });
    return { request };
  }

  it("refuses a member whose role in the pinned org the Platform can't say", async () => {
    for (const orgs of [
      () => new Response(null, { status: 503 }),
      () => Response.json({ organizations: [{ id: 'org_pinned', role: null }] }),
      () => Response.json({ organizations: [] }),
    ]) {
      const { request } = pinnedFactory(orgs);
      for (const method of ['GET', 'POST']) {
        // Sending a bearer token alongside the session cookie changes nothing.
        for (const headers of [{}, { Authorization: 'Bearer platform-token' }]) {
          const refused = await request(method, headers);
          expect(refused.status, `${method} ${JSON.stringify(headers)}`).toBe(403);
          expect(await refused.json()).toEqual({ error: 'forbidden' });
        }
      }
    }
  });

  it('gives the pinned-org role the Platform reports', async () => {
    const member = pinnedFactory(() => Response.json({ organizations: [{ id: 'org_pinned', role: 'member' }] }));
    expect((await member.request('POST')).status).toBe(200);
    const viewer = pinnedFactory(() => Response.json({ organizations: [{ id: 'org_pinned', role: 'viewer' }] }));
    expect((await viewer.request('POST')).status).toBe(403);
  });

  it("gives a Platform key what its scope grants, though Platform's verify calls every key a member", async () => {
    const keyFactory = (permissions: string[]) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          const url = String(input instanceof Request ? input.url : input);
          if (!url.endsWith('/auth/verify')) return new Response(null, { status: 404 });
          return Response.json({
            user: { id: 'key_1', email: null, firstName: 'CI', lastName: null },
            organizationId: 'org_1',
            authType: 'api-key',
            role: 'member',
            permissions,
            permissionsScoped: true,
            memberOrgIds: ['org_1'],
            apiKey: { id: 'key_1', scope: { projects: '*', permissions } },
          });
        }),
      );
      const app = new Hono();
      // Pinned, so a `.mastra-project.json` in the working directory can't pick another org.
      mountFactoryAuth(app, {
        provider: new MastraAuthStudio({ sharedApiUrl: 'http://localhost:3010/v1', organizationId: 'org_1' }),
      });
      app.patch('/web/factory/projects/p1', c => c.json({ ok: true }));
      app.post('/web/factory/projects/p1/work-items', c => c.json({ ok: true }));
      return (method: string, path: string) =>
        app.request(path, { method, headers: { Accept: 'application/json', Authorization: 'Bearer sk_factory' } });
    };

    const adminKey = keyFactory(['factory:read', 'factory:write', 'factory:manage']);
    expect((await adminKey('PATCH', '/web/factory/projects/p1')).status).toBe(200);

    const writeKey = keyFactory(['factory:read', 'factory:write']);
    const refused = await writeKey('PATCH', '/web/factory/projects/p1');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'organization_admin_required' });
    expect((await writeKey('POST', '/web/factory/projects/p1/work-items')).status).toBe(200);

    const readKey = keyFactory(['factory:read']);
    expect(await (await readKey('POST', '/web/factory/projects/p1/work-items')).json()).toMatchObject({
      error: 'read_only',
    });
  });
});

describe('mountFactoryAuth /auth routes (enabled)', () => {
  beforeEach(enableEnv);

  it('redirects /auth/login to the WorkOS login URL', async () => {
    const { app } = buildApp();
    const res = await app.request('/auth/login?returnTo=/dashboard');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://workos.example/login');
    expect(mockGetLoginUrl).toHaveBeenCalledOnce();
  });

  it('encodes returnTo into pipe-format state (MastraAuthStudio contract)', async () => {
    const { app } = buildApp();
    await app.request('/auth/login?returnTo=/dashboard');
    const state = mockGetLoginUrl.mock.calls[0]![1] as string;
    const pipeIndex = state.indexOf('|');
    expect(pipeIndex).toBeGreaterThan(0);
    expect(decodeURIComponent(state.slice(pipeIndex + 1))).toBe('/dashboard');
  });

  it('stashes returnTo in a short-lived cookie across the login round-trip', async () => {
    const { app } = buildApp();
    const res = await app.request('/auth/login?returnTo=/dashboard');
    expect(res.headers.get('set-cookie')).toContain('mastra_factory_return_to=%2Fdashboard');
  });

  it('rejects external returnTo in login (open-redirect protection)', async () => {
    const { app } = buildApp();
    await app.request('/auth/login?returnTo=https://evil.com');
    // The encoded state must carry the sanitized "/" path, not the external URL.
    const state = mockGetLoginUrl.mock.calls[0]![1] as string;
    expect(decodeURIComponent(state.split('|')[1]!)).toBe('/');
  });

  it('rejects protocol-relative returnTo', async () => {
    const { app } = buildApp();
    await app.request('/auth/login?returnTo=//evil.com');
    const state = mockGetLoginUrl.mock.calls[0]![1] as string;
    expect(decodeURIComponent(state.split('|')[1]!)).toBe('/');
  });

  it('handles the callback, applies cookies, and redirects to decoded returnTo', async () => {
    const { app } = buildApp();
    const state = `uuid-1|${encodeURIComponent('/dashboard')}`;
    const res = await app.request(`/auth/callback?code=abc&state=${state}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/dashboard');
    expect(res.headers.get('set-cookie')).toContain('wos_session=sealed');
    // Hono percent-decodes query values, so the provider sees the raw pipe form.
    expect(mockHandleCallback).toHaveBeenCalledWith('abc', 'uuid-1|/dashboard');
  });

  it('falls back to the returnTo cookie when the callback has no state', async () => {
    const { app } = buildApp();
    const res = await app.request('/auth/callback?code=abc', {
      headers: { Cookie: 'mastra_factory_return_to=%2Fconnect%2Fslack%3Fstate%3Dsigned' },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/connect/slack?state=signed');
    // The stash cookie must be cleared once consumed.
    expect(res.headers.get('set-cookie')).toContain('mastra_factory_return_to=;');
  });

  it('rejects an external URL smuggled into the returnTo cookie', async () => {
    const { app } = buildApp();
    const res = await app.request('/auth/callback?code=abc', {
      headers: { Cookie: `mastra_factory_return_to=${encodeURIComponent('https://evil.com')}` },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
  });

  it('redirects callback back to login when code is missing', async () => {
    const { app } = buildApp();
    const res = await app.request('/auth/callback');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login');
    expect(mockHandleCallback).not.toHaveBeenCalled();
  });

  it('surfaces an IdP denial on /signin, keeping the intended destination for a retry', async () => {
    const { app } = buildApp();
    const state = `uuid-1|${encodeURIComponent('/dashboard')}`;
    const res = await app.request(
      `/auth/callback?error=access_denied&error_description=You%20do%20not%20have%20access&state=${state}`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      '/signin?error=access_denied&error_description=You+do+not+have+access&returnTo=%2Fdashboard',
    );
    expect(mockHandleCallback).not.toHaveBeenCalled();
  });

  it('caps the denial values so a hostile IdP response cannot inflate the /signin URL', async () => {
    const { app } = buildApp();
    const res = await app.request(`/auth/callback?error=${'e'.repeat(200)}&error_description=${'d'.repeat(1000)}`);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location') ?? '', 'https://app.example');
    expect(location.searchParams.get('error')).toBe('e'.repeat(64));
    expect(location.searchParams.get('error_description')).toBe('d'.repeat(256));
  });

  it('redirects callback back to login when the code exchange fails', async () => {
    mockHandleCallback.mockRejectedValue(new Error('expired code'));
    const { app } = buildApp();
    const state = `uuid-1|${encodeURIComponent('/dashboard')}`;
    const res = await app.request(`/auth/callback?code=bad&state=${state}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login');
  });

  it('logout clears the session cookie and redirects to the WorkOS logout URL', async () => {
    const { app } = buildApp();
    const res = await app.request('/auth/logout');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://workos.example/logout');
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('logout still clears the session cookie when the provider has no logout URL', async () => {
    mockGetLogoutUrl.mockRejectedValue(new Error('no session'));
    const { app } = buildApp();
    const res = await app.request('/auth/logout');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('/auth/me reports authenticated:false when no session', async () => {
    mockAuthenticate.mockResolvedValue(null);
    const { app } = buildApp();
    const res = await app.request('/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false, user: null, provider: 'workos' });
  });

  it('/auth/me reports the user when authenticated', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_me',
      email: 'user@example.com',
      name: 'User',
      avatarUrl: 'https://avatars.example/user.png',
    });
    const { app } = buildApp();
    const res = await app.request('/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authenticated: true,
      telemetryEnabled: false,
      // No-org accounts are bootstrapped into a personal org during /auth/me.
      user: {
        userId: 'user_me',
        email: 'user@example.com',
        name: 'User',
        avatarUrl: 'https://avatars.example/user.png',
        organizationId: 'org_new',
        // The personal org was just made for them, so it's theirs.
        access: 'admin',
      },
      provider: 'workos',
    });
    expect(mockEnsureOrganization).toHaveBeenCalledWith('user_me');
  });

  it('/auth/me surfaces the organization id and stable user id to the SPA', async () => {
    mockAuthenticate.mockResolvedValue({
      workosId: 'user_1',
      email: 'user@example.com',
      name: 'User',
      organizationId: 'org_a',
    });
    const { app } = buildApp();
    const res = await app.request('/auth/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authenticated: true,
      telemetryEnabled: false,
      user: { email: 'user@example.com', name: 'User', organizationId: 'org_a', userId: 'user_1', access: 'write' },
      provider: 'workos',
    });
    expect(mockEnsureOrganization).not.toHaveBeenCalled();
  });
});

describe('org-tenant identity', () => {
  beforeEach(enableEnv);

  it('getFactoryAuthOrgId reads the organization id from the user shape', () => {
    expect(getFactoryAuthOrgId({ workosId: 'user_1', organizationId: 'org_a' })).toBe('org_a');
    expect(getFactoryAuthOrgId({ workosId: 'user_1' })).toBeUndefined();
    expect(getFactoryAuthOrgId(undefined)).toBeUndefined();
  });

  it('factoryUserOrgId keys personal users on their own rung, never the shared local scope', () => {
    expect(factoryUserOrgId({ workosId: 'user_1', organizationId: 'org_a' })).toBe('org_a');
    expect(factoryUserOrgId({ id: 'user_2' })).toBe('user:user_2');
    // No user at all means no per-user rung; callers fall back to `local`.
    expect(factoryUserOrgId(undefined)).toBeUndefined();
    expect(factoryUserOrgId({ email: 'no-id@example.com' })).toBeUndefined();
  });

  it('gate stashes organizationId and factoryAuthTenant returns { orgId, userId }', async () => {
    mockAuthenticate.mockResolvedValue({ workosId: 'user_1', organizationId: 'org_a', email: 'u@e.com' });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c) ?? { tenant: null }));

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_a', userId: 'user_1' });
    // The user already has an org — no bootstrap round-trip.
    expect(mockEnsureOrganization).not.toHaveBeenCalled();
  });

  it('gate bootstraps a no-org user so factoryAuthTenant yields the new org', async () => {
    mockAuthenticate.mockResolvedValue({ workosId: 'user_boot', email: 'boot@example.com' });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => c.json(factoryAuthTenant(c) ?? { tenant: null }));

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: 'org_new', userId: 'user_boot' });
    expect(mockEnsureOrganization).toHaveBeenCalledWith('user_boot');
  });

  it('factoryAuthTenant omits orgId for personal (no-org) users but keeps userId', async () => {
    // Bootstrap is best-effort: when org creation fails, the user genuinely
    // stays no-org, so the tenant must still expose a userId without an orgId.
    mockEnsureOrganization.mockResolvedValue(undefined as unknown as string);
    mockAuthenticate.mockResolvedValue({ workosId: 'user_solo', email: 'solo@e.com' });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => {
      const tenant = factoryAuthTenant(c);
      return c.json({ orgId: tenant?.orgId ?? null, userId: tenant?.userId ?? null });
    });

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: null, userId: 'user_solo' });
  });

  it('a thrown bootstrap error leaves the user no-org instead of failing the request', async () => {
    mockEnsureOrganization.mockRejectedValue(new Error('workos unavailable'));
    mockAuthenticate.mockResolvedValue({ workosId: 'user_err', email: 'err@e.com' });
    const app = new Hono();
    mountFactoryAuth(app, { redirectUri: 'http://localhost:4111/auth/callback' });
    app.get('/web/whoami', c => {
      const tenant = factoryAuthTenant(c);
      return c.json({ orgId: tenant?.orgId ?? null, userId: tenant?.userId ?? null });
    });

    const res = await app.request('/web/whoami', { headers: { Accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgId: null, userId: 'user_err' });
  });
});
