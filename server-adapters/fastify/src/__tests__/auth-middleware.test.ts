import { Mastra } from '@mastra/core';
import { registerApiRoute } from '@mastra/core/server';
import fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createAuthMiddleware, MastraServer } from '../index';

function createMastraWithAuth() {
  const mastra = new Mastra({ logger: false });
  const originalGetServer = mastra.getServer.bind(mastra);

  mastra.getServer = () =>
    ({
      ...originalGetServer(),
      auth: {
        authenticateToken: async (token: string) =>
          token === 'valid-token' ? { id: 'user-1', email: 'user@example.com' } : null,
        authorize: async () => true,
      },
    }) as any;

  return mastra;
}

const REFRESHED_COOKIE = 'session=valid; HttpOnly; Path=/';

function createMastraWithSessionRefresh() {
  const mastra = new Mastra({ logger: false });
  const originalGetServer = mastra.getServer.bind(mastra);

  mastra.getServer = () =>
    ({
      ...originalGetServer(),
      auth: {
        authenticateToken: async (_token: string, request: any) =>
          request.headers.get('cookie')?.includes('session=valid') ? { id: 'user-1' } : null,
        authorize: async (path: string) => path !== '/custom/forbidden',
        getSessionIdFromRequest: (request: Request) =>
          request.headers.get('cookie')?.includes('session=expired') ? 'session-1' : null,
        refreshSession: async () => ({ id: 'session-1' }),
        getSessionHeaders: () => ({ 'Set-Cookie': REFRESHED_COOKIE }),
      },
    }) as any;

  return mastra;
}

describe('Fastify built-in route authentication', () => {
  it('applies custom protection and public exceptions to concrete agent IDs', async () => {
    const routerOptions = { ignoreTrailingSlash: false, useSemicolonDelimiter: true };
    const app = fastify({ routerOptions });
    const mastra = new Mastra({
      logger: false,
      server: {
        auth: {
          protected: [/^\/service\/agents(?:\/|$)/],
          public: [
            ['/service/agents/demo', 'GET'],
            ['/service/agents/demo/profile', 'GET'],
            ['/service/agents/a%2Fb/profile', 'GET'],
          ],
          authenticateToken: async () => null,
        },
      },
    });
    try {
      const server = new MastraServer({ app, mastra, prefix: '/service' });
      await server.init();
      await server.registerRoute(app, {
        method: 'GET',
        path: '/agents/:agentId/profile',
        responseType: 'json',
        handler: async () => ({ ok: true }),
      });
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      for (const [path, status] of [
        ['/service/agents', 401],
        ['/%73ervice/agents', 401],
        ['/service/agents/private', 401],
        ['/service/agents/private%2Fid', 401],
        ['/service/agents/private%25id', 401],
        ['/service/agents/%ZZ', 400],
        ['/service/agents/%C3', 400],
        ['/service/agents/private/profile;view=%ZZ', 401],
        ['/service/agents/a%2Fb/profile', 200],
        ['/service/agents/a%252Fb/profile', 401],
        ['/service/agents/demo', 401],
        ['/service/agents/demo/profile', 200],
        ['/service/agents/private/profile', 401],
        ['/service/agents/%64emo/profile?view=short', 200],
      ] as const) {
        expect.soft((await fetch(base + path)).status, path).toBe(status);
      }
    } finally {
      await app.close();
    }
  });

  it('requires credentials for equivalent encodings of protected routes', async () => {
    const app = fastify();
    const mastra = new Mastra({
      logger: false,
      server: { auth: { authenticateToken: async token => (token === 'valid-token' ? { id: 'user-1' } : null) } },
    });
    try {
      await new MastraServer({ app, mastra }).init();
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      for (const path of ['/api/agents', '/%61pi/agents', '/api/%61gents', '/%61pi/agents/demo']) {
        expect((await fetch(base + path)).status, path).toBe(401);
      }
      const response = await fetch(`${base}/%61pi/agents`, { headers: { Authorization: 'Bearer valid-token' } });
      expect(response.status).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('Fastify auth middleware helper', () => {
  let app: ReturnType<typeof fastify> | null = null;

  afterEach(async () => {
    if (!app) return;
    await app.close();
    app = null;
  });

  it('passes the same concrete path to authorization for custom routes and middleware', async () => {
    const mastra = new Mastra({
      logger: false,
      server: {
        auth: {
          authenticateToken: async () => ({ id: 'user' }),
          authorize: async path => path !== '/custom/demo' && path !== '/raw/demo',
        },
      },
    });
    const routerOptions = { ignoreTrailingSlash: false, useSemicolonDelimiter: true };
    app = fastify({ routerOptions });
    const adapter = new MastraServer({
      app,
      mastra,
      customApiRoutes: [
        registerApiRoute('/custom/:id', {
          method: 'GET',
          requiresAuth: true,
          handler: async c => c.json({ ok: true }),
        }),
      ],
    });
    await adapter.init();
    app.get('/raw/:id', { preHandler: createAuthMiddleware({ mastra }) }, async () => ({ ok: true }));
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    for (const prefix of ['custom', 'raw']) {
      for (const [id, status] of [
        ['demo;extra', prefix === 'custom' ? 200 : 403],
        ['demo', 403],
        ['%64emo', 403],
        ['other', 200],
      ] as const) {
        const response = await fetch(`${url}/${prefix}/${id}?view=full`, {
          headers: { Authorization: 'Bearer valid-token' },
        });
        expect(response.status).toBe(status);
      }
    }
  });

  it('protects raw Fastify routes outside Mastra route registration', async () => {
    const mastra = createMastraWithAuth();
    app = fastify();
    const adapter = new MastraServer({ app, mastra });

    adapter.registerContextMiddleware();

    app.get('/custom/protected', { preHandler: createAuthMiddleware({ mastra }) }, async request => {
      const user = request.requestContext.get('mastra__user') as { id: string };
      return { userId: user.id };
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to get server address');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const unauthenticated = await fetch(`${baseUrl}/custom/protected`);
    expect(unauthenticated.status).toBe(401);

    const authenticated = await fetch(`${baseUrl}/custom/protected`, {
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(authenticated.status).toBe(200);
    await expect(authenticated.json()).resolves.toEqual({ userId: 'user-1' });
  });

  it('allows opting a raw Fastify route out with requiresAuth false', async () => {
    const mastra = createMastraWithAuth();
    app = fastify();
    const adapter = new MastraServer({ app, mastra });

    adapter.registerContextMiddleware();

    app.get('/custom/public', { preHandler: createAuthMiddleware({ mastra, requiresAuth: false }) }, async () => {
      return { ok: true };
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to get server address');

    const response = await fetch(`http://127.0.0.1:${address.port}/custom/public`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it('forwards refreshed session headers after a transparent session refresh', async () => {
    const mastra = createMastraWithSessionRefresh();
    app = fastify();
    const adapter = new MastraServer({ app, mastra });

    adapter.registerContextMiddleware();

    const preHandler = createAuthMiddleware({ mastra });
    app.get('/custom/protected', { preHandler }, async () => ({ ok: true }));
    app.get('/custom/forbidden', { preHandler }, async () => ({ ok: true }));

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to get server address');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const allowed = await fetch(`${baseUrl}/custom/protected`, { headers: { Cookie: 'session=expired' } });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('set-cookie')).toBe(REFRESHED_COOKIE);

    const denied = await fetch(`${baseUrl}/custom/forbidden`, { headers: { Cookie: 'session=expired' } });
    expect(denied.status).toBe(403);
    expect(denied.headers.get('set-cookie')).toBe(REFRESHED_COOKIE);
  });
});
