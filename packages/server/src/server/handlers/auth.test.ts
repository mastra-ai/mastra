/**
 * Tests for auth route handlers.
 *
 * Covers server-side issues from https://github.com/mastra-ai/mastra/issues/13901:
 * - SSO login handler should use routePrefix for callback URI (not hardcoded /api)
 * - SSO callback handler should allow cross-origin post-login redirects
 * - Capabilities handler should pass routePrefix to buildCapabilities
 */

import { Mastra } from '@mastra/core';
import type { MastraAuthProvider, MastraServerConfig } from '@mastra/core/server';
import { describe, it, expect, vi } from 'vitest';

import { MASTRA_USER_PERMISSIONS_KEY } from '../constants';
import { ssoCallbackQuerySchema } from '../schemas/auth';
import {
  GET_AUTH_CAPABILITIES_ROUTE,
  GET_CURRENT_USER_ROUTE,
  GET_PERMISSION_PATTERNS_ROUTE,
  GET_ROLE_PERMISSIONS_ROUTE,
  GET_SSO_LOGIN_ROUTE,
  GET_SSO_CALLBACK_ROUTE,
  POST_LOGOUT_ROUTE,
  POST_REFRESH_ROUTE,
} from './auth';
import { createTestServerContext } from './test-utils';

// =============================================================================
// Mock Auth Provider
// =============================================================================

function createMockSSOProvider() {
  return {
    name: 'mock-sso',
    authenticateToken: vi.fn().mockResolvedValue(null),
    authorizeUser: vi.fn().mockResolvedValue(true),

    // ISSOProvider
    getLoginUrl: vi.fn((redirectUri: string, state: string) => {
      return `https://sso.example.com/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;
    }),
    getLoginButtonConfig: vi.fn(() => ({
      provider: 'mock',
      text: 'Sign in with Mock',
    })),
    handleCallback: vi.fn(async () => ({
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      tokens: { accessToken: 'access-token', refreshToken: 'refresh-token' },
      cookies: ['session=abc; Path=/; HttpOnly'],
    })),

    // Bypass EE license requirement in tests
    isSimpleAuth: true,
  } as unknown as MastraAuthProvider;
}

function createMastraWithAuth(auth: MastraAuthProvider): Mastra {
  const mastra = new Mastra({ logger: false });
  const originalGetServer = mastra.getServer.bind(mastra);
  vi.spyOn(mastra, 'getServer').mockImplementation(() => {
    const server = originalGetServer() || ({} as MastraServerConfig);
    return { ...server, auth } as MastraServerConfig;
  });
  return mastra;
}

// =============================================================================
// Issue #3: SSO login handler hardcodes /api/ in callback URI
// =============================================================================

describe('GET /auth/sso/login — callback URI prefix', () => {
  it('should use routePrefix for the OAuth callback URI instead of hardcoded /api', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/mastra/auth/sso/login');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      routePrefix: '/mastra',
      redirect_uri: undefined,
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    expect(mockAuth.getLoginUrl).toHaveBeenCalledOnce();
    const callbackUri = (mockAuth.getLoginUrl as any).mock.calls[0][0];

    expect(callbackUri).toBe('http://localhost:4000/mastra/auth/sso/callback');
    expect(callbackUri).not.toContain('/api/');
  });

  it('should default to /api prefix when routePrefix is not provided', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/api/auth/sso/login');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      redirect_uri: undefined,
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    const callbackUri = (mockAuth.getLoginUrl as any).mock.calls[0][0];
    expect(callbackUri).toBe('http://localhost:4000/api/auth/sso/callback');
  });

  it('should handle routePrefix with trailing slash', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/custom-api/auth/sso/login');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      routePrefix: '/custom-api/',
      redirect_uri: undefined,
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    const callbackUri = (mockAuth.getLoginUrl as any).mock.calls[0][0];
    expect(callbackUri).toBe('http://localhost:4000/custom-api/auth/sso/callback');
  });

  it('should reject external redirect_uri to prevent open-redirect attacks', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/api/auth/sso/login');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      redirect_uri: 'https://evil.com/phish',
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    // The state should encode '/' (fallback) not the evil URL
    const stateArg = (mockAuth.getLoginUrl as any).mock.calls[0][1] as string;
    const [, encodedRedirect] = stateArg.split('|', 2);
    const decodedRedirect = decodeURIComponent(encodedRedirect);
    expect(decodedRedirect).toBe('/');
  });

  it('should allow localhost redirect_uri on different port', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/api/auth/sso/login');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      redirect_uri: 'http://localhost:4111/agents',
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    const stateArg = (mockAuth.getLoginUrl as any).mock.calls[0][1] as string;
    const [, encodedRedirect] = stateArg.split('|', 2);
    const decodedRedirect = decodeURIComponent(encodedRedirect);
    expect(decodedRedirect).toBe('http://localhost:4111/agents');
  });
});

// =============================================================================
// Public host behind a gateway that rewrites X-Forwarded-Host
// =============================================================================

describe('GET /auth/sso/login — public host behind a rewriting gateway', () => {
  // Railway's gateway overwrites X-Forwarded-Host with its own internal domain,
  // so the edge in front of it forwards the browser-facing host in
  // X-Mastra-Public-Host. Resolving the origin from X-Forwarded-Host instead
  // produced an internal *.up.railway.app callback that the platform's OAuth
  // redirect_uri allowlist rejected outright.
  const gatewayHeaders = {
    'x-mastra-public-host': 'my-project--qa.studio.example.com',
    'x-forwarded-host': 'my-project-qa-qa.up.railway.app',
  };

  it('should build the OAuth callback URI from the public host, not the gateway host', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://internal-hostname:8080/api/auth/sso/login', {
      headers: new Headers(gatewayHeaders),
    });
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      redirect_uri: undefined,
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    const callbackUri = (mockAuth.getLoginUrl as any).mock.calls[0][0];
    expect(callbackUri).toBe('https://my-project--qa.studio.example.com/api/auth/sso/callback');
  });

  it('should treat the public host as same-origin when validating the post-login redirect', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://internal-hostname:8080/api/auth/sso/login', {
      headers: new Headers(gatewayHeaders),
    });
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      redirect_uri: 'https://my-project--qa.studio.example.com/agents',
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    // Resolving the origin as the gateway host makes this fail the same-origin
    // check and silently collapse to '/', dropping the user's landing page.
    const stateArg = (mockAuth.getLoginUrl as any).mock.calls[0][1] as string;
    const [, encodedRedirect] = stateArg.split('|', 2);
    expect(decodeURIComponent(encodedRedirect)).toBe('https://my-project--qa.studio.example.com/agents');
  });

  it('should still reject an external redirect_uri when a public host is set', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://internal-hostname:8080/api/auth/sso/login', {
      headers: new Headers(gatewayHeaders),
    });
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      redirect_uri: 'https://evil.com/phish',
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    const stateArg = (mockAuth.getLoginUrl as any).mock.calls[0][1] as string;
    const [, encodedRedirect] = stateArg.split('|', 2);
    expect(decodeURIComponent(encodedRedirect)).toBe('/');
  });
});

// =============================================================================
// Issue #4: SSO callback rejects cross-origin post-login redirects
// =============================================================================

describe('GET /auth/sso/callback — provider errors', () => {
  it('returns the provider error without exchanging a code or creating a session', async () => {
    const auth = createMockSSOProvider();
    const mastra = createMastraWithAuth(auth);
    const query = ssoCallbackQuerySchema.parse({
      error: 'invalid_request',
      error_description: 'PKCE is required for this client.',
      state: 'untrusted|https%3A%2F%2Fevil.com',
    });
    const response = (await GET_SSO_CALLBACK_ROUTE.handler({
      ...createTestServerContext({ mastra }),
      request: new Request('http://localhost:4111/api/auth/sso/callback'),
      ...query,
    })) as Response;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_request',
      error_description: 'PKCE is required for this client.',
    });
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(auth.handleCallback).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { code: '' },
    { error: '' },
    { code: 'code', error: 'access_denied' },
    { error: 'x'.repeat(65) },
    { error: 'access_denied', error_description: 'x'.repeat(257) },
  ])('rejects malformed callback parameters %j', query => {
    expect(ssoCallbackQuerySchema.safeParse(query).success).toBe(false);
  });

  it('accepts a provider error without state or description', () => {
    expect(ssoCallbackQuerySchema.safeParse({ error: 'access_denied' }).success).toBe(true);
  });
});

describe('GET /auth/sso/callback — cross-origin redirect', () => {
  it('should allow cross-origin redirect when Studio runs on a different port', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const studioRedirect = 'http://localhost:4111/agents';
    const state = `some-uuid|${encodeURIComponent(studioRedirect)}`;

    const request = new Request(
      `http://localhost:4000/api/auth/sso/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
    );
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      code: 'auth-code-123',
      state,
    };

    const response = (await GET_SSO_CALLBACK_ROUTE.handler(ctx as any)) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(studioRedirect);
  });

  it('should redirect to baseUrl root when no redirect is specified in state', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/api/auth/sso/callback?code=auth-code-123');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      code: 'auth-code-123',
      state: undefined,
    };

    const response = (await GET_SSO_CALLBACK_ROUTE.handler(ctx as any)) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('http://localhost:4000/');
  });

  it('should reject redirect to external origin (open-redirect prevention)', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const externalRedirect = 'https://evil.com/phish';
    const state = `some-uuid|${encodeURIComponent(externalRedirect)}`;

    const request = new Request(
      `http://localhost:4000/api/auth/sso/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
    );
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      code: 'auth-code-123',
      state,
    };

    const response = (await GET_SSO_CALLBACK_ROUTE.handler(ctx as any)) as Response;

    expect(response.status).toBe(302);
    // Should fall back to baseUrl, NOT redirect to evil.com
    expect(response.headers.get('Location')).toBe('http://localhost:4000/');
  });
});

describe('SSO post-login redirect targets', () => {
  const offOrigin = [
    '//other.example/x',
    '/\\other.example/x',
    '/\t/other.example/x',
    'agents',
    'ftp://other.example/x',
  ];

  it.each(offOrigin)('login stores / for %j', async target => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);
    const ctx = {
      ...createTestServerContext({ mastra }),
      request: new Request('https://app.example.com/api/auth/sso/login'),
      redirect_uri: target,
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    const stateArg = (mockAuth.getLoginUrl as any).mock.calls[0][1] as string;
    expect(decodeURIComponent(stateArg.split('|', 2)[1]!)).toBe('/');
  });

  it('login keeps a same-origin path', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);
    const ctx = {
      ...createTestServerContext({ mastra }),
      request: new Request('https://app.example.com/api/auth/sso/login'),
      redirect_uri: '/agents/a1?tab=chat',
    };

    await GET_SSO_LOGIN_ROUTE.handler(ctx as any);

    const stateArg = (mockAuth.getLoginUrl as any).mock.calls[0][1] as string;
    expect(decodeURIComponent(stateArg.split('|', 2)[1]!)).toBe('/agents/a1?tab=chat');
  });

  it.each([...offOrigin, '@other.example/x', '.other.example/x', ':8080/x'])(
    'callback redirects to the origin root for %j',
    async target => {
      const mastra = createMastraWithAuth(createMockSSOProvider());
      const state = `some-uuid|${encodeURIComponent(target)}`;
      const ctx = {
        ...createTestServerContext({ mastra }),
        request: new Request(`https://app.example.com/api/auth/sso/callback?code=c&state=${encodeURIComponent(state)}`),
        code: 'c',
        state,
      };

      const response = (await GET_SSO_CALLBACK_ROUTE.handler(ctx as any)) as Response;

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('https://app.example.com/');
    },
  );

  it('callback keeps a same-origin path', async () => {
    const mastra = createMastraWithAuth(createMockSSOProvider());
    const state = `some-uuid|${encodeURIComponent('/agents/a1?tab=chat')}`;
    const ctx = {
      ...createTestServerContext({ mastra }),
      request: new Request(`https://app.example.com/api/auth/sso/callback?code=c&state=${encodeURIComponent(state)}`),
      code: 'c',
      state,
    };

    const response = (await GET_SSO_CALLBACK_ROUTE.handler(ctx as any)) as Response;

    expect(response.headers.get('Location')).toBe('https://app.example.com/agents/a1?tab=chat');
  });

  it('callback error redirect stays on the origin when the provider rejects the code', async () => {
    const mockAuth = createMockSSOProvider();
    (mockAuth as any).handleCallback = vi.fn(async () => {
      throw new Error('bad code');
    });
    const mastra = createMastraWithAuth(mockAuth);
    const state = `some-uuid|${encodeURIComponent('@other.example/x')}`;
    const ctx = {
      ...createTestServerContext({ mastra }),
      request: new Request(`https://app.example.com/api/auth/sso/callback?code=c&state=${encodeURIComponent(state)}`),
      code: 'c',
      state,
    };

    const response = (await GET_SSO_CALLBACK_ROUTE.handler(ctx as any)) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://app.example.com/?error=bad%20code');
  });
});

// =============================================================================
// Issue #5: Capabilities handler should pass routePrefix to buildCapabilities
// =============================================================================

describe('GET /auth/capabilities — SSO URL respects routePrefix', () => {
  it('should return SSO login URL with custom routePrefix', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/mastra/auth/capabilities');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
      routePrefix: '/mastra',
    };

    const result = (await GET_AUTH_CAPABILITIES_ROUTE.handler(ctx as any)) as any;

    expect(result.enabled).toBe(true);
    expect(result.login).not.toBeNull();
    expect(result.login.sso.url).toBe('/mastra/auth/sso/login');
  });

  it('should default to /api in SSO login URL when no routePrefix', async () => {
    const mockAuth = createMockSSOProvider();
    const mastra = createMastraWithAuth(mockAuth);

    const request = new Request('http://localhost:4000/api/auth/capabilities');
    const ctx = {
      ...createTestServerContext({ mastra }),
      request,
    };

    const result = (await GET_AUTH_CAPABILITIES_ROUTE.handler(ctx as any)) as any;

    expect(result.enabled).toBe(true);
    expect(result.login).not.toBeNull();
    expect(result.login.sso.url).toBe('/api/auth/sso/login');
  });
});

// =============================================================================
// Capabilities: no auth provider configured
// =============================================================================

describe('GET /auth/capabilities — no auth provider', () => {
  it('should return enabled: false when no auth provider is configured', async () => {
    const mockMastra = {
      getServer: () => ({
        auth: {
          // No authenticateToken — not a provider
          protected: ['/api/*'],
        },
      }),
    };

    const mockRequest = {
      headers: new Headers(),
    };

    const result = await GET_AUTH_CAPABILITIES_ROUTE.handler({
      mastra: mockMastra,
      request: mockRequest,
    } as any);

    expect(result).toEqual({ enabled: false, login: null });
  });
});

// =============================================================================
// GET /auth/roles/:roleId/permissions
// =============================================================================

describe('GET /auth/roles/:roleId/permissions', () => {
  function createMastraWithRBAC(rbac: any) {
    const mockAuth = createMockSSOProvider();
    const mastra = new Mastra({ logger: false });
    const originalGetServer = mastra.getServer.bind(mastra);
    vi.spyOn(mastra, 'getServer').mockImplementation(() => {
      const server = originalGetServer() || ({} as any);
      return { ...server, auth: mockAuth, rbac } as any;
    });
    return mastra;
  }

  it('should return permissions for a valid role when caller is admin', async () => {
    const rbac = {
      getPermissionsForRole: vi.fn().mockResolvedValue(['*:read', '*:execute']),
    };
    const mastra = createMastraWithRBAC(rbac);

    const requestContext = new Map([[MASTRA_USER_PERMISSIONS_KEY, ['*']]]);
    const ctx = {
      ...createTestServerContext({ mastra }),
      requestContext,
      roleId: 'member',
    };

    const result = (await GET_ROLE_PERMISSIONS_ROUTE.handler(ctx as any)) as any;
    expect(result).toEqual({ roleId: 'member', permissions: ['*:read', '*:execute'] });
    expect(rbac.getPermissionsForRole).toHaveBeenCalledWith('member');
  });

  it('should throw 403 when caller is not admin', async () => {
    const rbac = {
      getPermissionsForRole: vi.fn().mockResolvedValue([]),
    };
    const mastra = createMastraWithRBAC(rbac);

    const requestContext = new Map([[MASTRA_USER_PERMISSIONS_KEY, ['*:read']]]);
    const ctx = {
      ...createTestServerContext({ mastra }),
      requestContext,
      roleId: 'viewer',
    };

    await expect(GET_ROLE_PERMISSIONS_ROUTE.handler(ctx as any)).rejects.toThrow('Admin access required');
    expect(rbac.getPermissionsForRole).not.toHaveBeenCalled();
  });

  it('should throw 404 when RBAC provider lacks getPermissionsForRole', async () => {
    const rbac = {}; // No getPermissionsForRole
    const mastra = createMastraWithRBAC(rbac);

    const requestContext = new Map([[MASTRA_USER_PERMISSIONS_KEY, ['*']]]);
    const ctx = {
      ...createTestServerContext({ mastra }),
      requestContext,
      roleId: 'member',
    };

    await expect(GET_ROLE_PERMISSIONS_ROUTE.handler(ctx as any)).rejects.toThrow(
      'RBAC provider does not support role permission resolution',
    );
  });
});

describe('GET /auth/permission-patterns', () => {
  it('returns the authoritative permission-pattern strings from core', async () => {
    const result = (await GET_PERMISSION_PATTERNS_ROUTE.handler({} as any)) as { patterns: string[] };

    expect(Array.isArray(result.patterns)).toBe(true);
    expect(result.patterns.length).toBeGreaterThan(0);
    // Patterns are the keys of core's PERMISSION_PATTERNS; sanity-check a couple
    // of well-known entries and the wildcard.
    expect(result.patterns).toContain('*');
    expect(result.patterns).toContain('agents:read');
    // Every entry is a plain string (resource:action or wildcard).
    expect(result.patterns.every(p => typeof p === 'string')).toBe(true);
  });

  it('requires authentication but no specific permission', () => {
    expect(GET_PERMISSION_PATTERNS_ROUTE.requiresAuth).toBe(true);
    expect(GET_PERMISSION_PATTERNS_ROUTE.requiresPermission).toBeUndefined();
  });

  it('has correct path and method', () => {
    expect(GET_PERMISSION_PATTERNS_ROUTE.path).toBe('/auth/permission-patterns');
    expect(GET_PERMISSION_PATTERNS_ROUTE.method).toBe('GET');
  });
});

// =============================================================================
// POST /auth/logout — https://github.com/mastra-ai/mastra/issues/24456
//
// Logout reported `{ success: true }` even when nothing could possibly have been
// logged out, while POST /auth/refresh returns 404 for the same missing
// capability. These lock in the capability-based contract.
// =============================================================================

describe('POST /auth/logout — provider capability contract', () => {
  async function logout(auth: unknown) {
    const mastra = auth === undefined ? { getServer: () => ({}) } : { getServer: () => ({ auth }) };
    return (await POST_LOGOUT_ROUTE.handler({
      mastra,
      request: { headers: new Headers(), url: 'http://localhost:4111/api/auth/logout' },
    } as any)) as Response;
  }

  // 404s surface as a thrown HTTPException for the framework layer to
  // serialize, which is exactly how POST /auth/refresh reports the same thing.
  async function expectNotConfigured(auth: unknown) {
    await expect(logout(auth)).rejects.toMatchObject({ status: 404, message: 'Logout not configured' });
  }

  it('returns 404 when no auth provider is configured', async () => {
    await expectNotConfigured(undefined);
  });

  it('returns 404 when the provider has no logout capability at all', async () => {
    await expectNotConfigured({
      name: 'token-only',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      isSimpleAuth: true,
    });
  });

  it('succeeds for an SSO-only provider that can only supply a logout URL', async () => {
    // No destroySession and no getClearSessionHeaders — but logout is still
    // meaningful, so this must not 404.
    const response = await logout({
      name: 'sso-only',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      getLogoutUrl: vi.fn(async () => 'https://sso.example.com/logout'),
      isSimpleAuth: true,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      redirectTo: 'https://sso.example.com/logout',
    });
  });

  it('destroys the session and clears cookies when the provider supports it', async () => {
    const destroySession = vi.fn(async () => {});
    const response = await logout({
      name: 'session',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      getSessionIdFromRequest: vi.fn(() => 'session-1'),
      destroySession,
      getClearSessionHeaders: vi.fn(() => ({ 'Set-Cookie': 'session=; Max-Age=0' })),
      isSimpleAuth: true,
    });

    expect(response.status).toBe(200);
    expect(destroySession).toHaveBeenCalledWith('session-1');
    expect(response.headers.get('Set-Cookie')).toBe('session=; Max-Age=0');
  });

  it('stays successful when there is no active session, since logout is idempotent', async () => {
    // Unlike /auth/refresh (401 without a session), the desired end state of
    // logout is already satisfied, so this is a success.
    const destroySession = vi.fn(async () => {});
    const response = await logout({
      name: 'session',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      getSessionIdFromRequest: vi.fn(() => undefined),
      destroySession,
      getClearSessionHeaders: vi.fn(() => ({ 'Set-Cookie': 'session=; Max-Age=0' })),
      isSimpleAuth: true,
    });

    expect(response.status).toBe(200);
    expect(destroySession).not.toHaveBeenCalled();
    expect(response.headers.get('Set-Cookie')).toBe('session=; Max-Age=0');
  });
});

describe('GET /auth/me — forwards a renewed session cookie', () => {
  function providerWithPending(consume: (req: Request) => Record<string, string> | undefined) {
    return {
      name: 'renewing',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      getCurrentUser: vi.fn(async () => ({ id: 'user-1', email: 'a@b.com' })),
      consumePendingResponseHeaders: vi.fn(consume),
      isSimpleAuth: true,
    } as unknown as MastraAuthProvider;
  }

  it('attaches pending provider headers as __refreshHeaders', async () => {
    const request = new Request('http://localhost:4111/api/auth/me');
    const auth = providerWithPending(req => (req === request ? { 'Set-Cookie': 'wos-session=v2; Path=/' } : undefined));

    const result = (await GET_CURRENT_USER_ROUTE.handler({
      mastra: createMastraWithAuth(auth),
      request,
    } as any)) as any;

    expect(result.id).toBe('user-1');
    expect(result.__refreshHeaders).toEqual({ 'Set-Cookie': 'wos-session=v2; Path=/' });
  });

  it('still returns the user when the hook throws', async () => {
    const auth = providerWithPending(() => {
      throw new Error('boom');
    });

    const result = (await GET_CURRENT_USER_ROUTE.handler({
      mastra: createMastraWithAuth(auth),
      request: new Request('http://localhost:4111/api/auth/me'),
    } as any)) as any;

    expect(result.id).toBe('user-1');
    expect(result.__refreshHeaders).toBeUndefined();
  });
});

// =============================================================================
// Legacy session cookie clearing (SP-5): every response that sets or clears the
// session cookie also expires legacy (e.g. shared parent-domain) copies.
// =============================================================================

describe('legacy session cookie clearing', () => {
  const LEGACY = [
    'wos-session=; Path=/; Max-Age=0; Secure',
    'wos-session=; Path=/; Max-Age=0; Secure; Domain=.mastra.cloud',
  ];

  it('SSO callback appends the legacy clears after the new session cookie', async () => {
    const mockAuth = Object.assign(createMockSSOProvider(), {
      getLegacySessionClearCookies: vi.fn(() => LEGACY),
    }) as unknown as MastraAuthProvider;
    const mastra = createMastraWithAuth(mockAuth);
    const request = new Request('http://localhost:4000/api/auth/sso/callback?code=c');
    const response = (await GET_SSO_CALLBACK_ROUTE.handler({
      ...createTestServerContext({ mastra }),
      request,
      code: 'c',
      state: undefined,
    } as any)) as Response;

    expect(response.headers.getSetCookie()).toEqual(['session=abc; Path=/; HttpOnly', ...LEGACY]);
  });

  it('logout appends the legacy clears', async () => {
    const auth = {
      name: 'session',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      getSessionIdFromRequest: vi.fn(() => undefined),
      destroySession: vi.fn(),
      getClearSessionHeaders: vi.fn(() => ({ 'Set-Cookie': '__Host-wos-session=; Max-Age=0' })),
      getLegacySessionClearCookies: vi.fn(() => LEGACY),
      isSimpleAuth: true,
    };
    const response = (await POST_LOGOUT_ROUTE.handler({
      mastra: { getServer: () => ({ auth }) },
      request: { headers: new Headers(), url: 'http://localhost:4111/api/auth/logout' },
    } as any)) as Response;

    expect(response.headers.getSetCookie()).toEqual(['__Host-wos-session=; Max-Age=0', ...LEGACY]);
  });

  it('refresh appends the legacy clears', async () => {
    const auth = {
      name: 'session',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      getSessionIdFromRequest: vi.fn(() => 'old'),
      refreshSession: vi.fn(async () => ({ id: 'new', userId: 'u', expiresAt: new Date(), createdAt: new Date() })),
      getSessionHeaders: vi.fn(() => ({ 'Set-Cookie': '__Host-wos-session=new; Path=/' })),
      getLegacySessionClearCookies: vi.fn(() => LEGACY),
      isSimpleAuth: true,
    };
    const response = (await POST_REFRESH_ROUTE.handler({
      mastra: { getServer: () => ({ auth }) },
      request: new Request('http://localhost:4111/api/auth/refresh', { method: 'POST' }),
    } as any)) as Response;

    expect(response.headers.getSetCookie()).toEqual(['__Host-wos-session=new; Path=/', ...LEGACY]);
  });

  it('providers without legacy clears are unaffected', async () => {
    const auth = {
      name: 'session',
      authenticateToken: vi.fn(),
      authorizeUser: vi.fn(),
      getSessionIdFromRequest: vi.fn(() => undefined),
      destroySession: vi.fn(),
      getClearSessionHeaders: vi.fn(() => ({ 'Set-Cookie': 'session=; Max-Age=0' })),
      isSimpleAuth: true,
    };
    const response = (await POST_LOGOUT_ROUTE.handler({
      mastra: { getServer: () => ({ auth }) },
      request: { headers: new Headers(), url: 'http://localhost:4111/api/auth/logout' },
    } as any)) as Response;

    expect(response.headers.getSetCookie()).toEqual(['session=; Max-Age=0']);
  });
});
