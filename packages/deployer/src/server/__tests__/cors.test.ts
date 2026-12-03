import { Mastra } from '@mastra/core/mastra';
import { SimpleAuth, registerApiRoute } from '@mastra/core/server';
import { createRoute } from '@mastra/server/server-adapter';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createHonoServer } from '../index';

const preflight = (path: string, origin: string) =>
  new Request(`http://localhost${path}`, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'POST',
    },
  });

describe('server CORS', () => {
  it('uses the legacy CORS config for every route', async () => {
    const mastra = new Mastra({
      server: {
        cors: {
          origin: ['https://app.example'],
          credentials: true,
        },
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/api/agents', 'https://app.example'));

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });

  it('uses route-specific CORS config for preflight requests', async () => {
    const mastra = new Mastra({
      server: {
        apiRoutes: [
          registerApiRoute('/custom/webhook', {
            method: 'POST',
            handler: c => c.json({ ok: true }),
            requiresAuth: false,
            cors: {
              origin: ['https://customer-saas.example'],
              credentials: true,
            },
          }),
        ],
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const customResponse = await app.request(preflight('/custom/webhook', 'https://customer-saas.example'));
    const otherResponse = await app.request(preflight('/api/agents', 'https://customer-saas.example'));

    expect(customResponse.headers.get('Access-Control-Allow-Origin')).toBe('https://customer-saas.example');
    expect(customResponse.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(otherResponse.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(otherResponse.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });

  it('uses server CORS config for createRoute routes', async () => {
    const route = createRoute({
      method: 'POST',
      path: '/custom/validated',
      responseType: 'json',
      requiresAuth: false,
      bodySchema: z.object({ name: z.string() }),
      handler: async ({ name }) => ({ greeting: `Hello, ${name}` }),
    });
    const mastra = new Mastra({
      server: {
        cors: { origin: ['https://app.example'] },
        apiRoutes: [route],
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const preflightResponse = await app.request(preflight('/custom/validated', 'https://app.example'));
    const routeResponse = await app.request('/custom/validated', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ada' }),
    });

    expect(preflightResponse.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example');
    expect(routeResponse.status).toBe(200);
    await expect(routeResponse.json()).resolves.toEqual({ greeting: 'Hello, Ada' });
  });

  it('uses route-specific CORS config for internal API routes', async () => {
    const mastra = new Mastra({
      server: {
        apiRoutes: [
          {
            path: '/api/agents/support-agent/channels/web/webhook',
            method: 'POST',
            handler: c => c.json({ ok: true }),
            requiresAuth: false,
            _mastraInternal: true,
            cors: {
              origin: ['https://customer-saas.example'],
              credentials: true,
            },
          },
        ],
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const channelResponse = await app.request(
      preflight('/api/agents/support-agent/channels/web/webhook', 'https://customer-saas.example'),
    );
    const otherResponse = await app.request(preflight('/api/agents', 'https://customer-saas.example'));

    expect(channelResponse.headers.get('Access-Control-Allow-Origin')).toBe('https://customer-saas.example');
    expect(channelResponse.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(otherResponse.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(otherResponse.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });

  it('does not inherit auth credential defaults for route-specific CORS config', async () => {
    const mastra = new Mastra({
      server: {
        auth: {
          authenticateToken: async () => ({ id: 'user' }),
        },
        apiRoutes: [
          registerApiRoute('/custom/webhook', {
            method: 'POST',
            handler: c => c.json({ ok: true }),
            requiresAuth: false,
            cors: {
              origin: ['https://customer-saas.example'],
            },
          }),
        ],
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/custom/webhook', 'https://customer-saas.example'));

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://customer-saas.example');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });

  it('reflects the origin without credentials when auth is set and no origin is configured', async () => {
    const mastra = new Mastra({
      server: {
        auth: {
          authenticateToken: async () => ({ id: 'user' }),
        },
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/api/agents', 'https://evil.example'));

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://evil.example');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });

  it('allows credentials by default for explicitly configured origins when auth is set', async () => {
    const mastra = new Mastra({
      server: {
        auth: {
          authenticateToken: async () => ({ id: 'user' }),
        },
        cors: { origin: ['https://app.example'] },
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/api/agents', 'https://app.example'));

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });

  it('respects an explicit credentials setting when auth is set without origins', async () => {
    const mastra = new Mastra({
      server: {
        auth: {
          authenticateToken: async () => ({ id: 'user' }),
        },
        cors: { credentials: true },
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/api/agents', 'https://app.example'));

    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });

  it('matches dynamic route paths for route-specific CORS config', async () => {
    const mastra = new Mastra({
      server: {
        apiRoutes: [
          registerApiRoute('/custom/:id/webhook', {
            method: 'POST',
            handler: c => c.json({ id: c.req.param('id') }),
            requiresAuth: false,
            cors: {
              origin: ['https://customer-saas.example'],
              credentials: true,
            },
          }),
        ],
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/custom/tenant-1/webhook', 'https://customer-saas.example'));

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://customer-saas.example');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });

  it('applies default Mastra CORS headers to route-specific config', async () => {
    const mastra = new Mastra({
      server: {
        apiRoutes: [
          registerApiRoute('/custom/webhook', {
            method: 'POST',
            handler: c => c.json({ ok: true }),
            requiresAuth: false,
            cors: {
              origin: ['https://custom.example'],
              allowHeaders: ['x-custom-header'],
            },
          }),
        ],
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/custom/webhook', 'https://custom.example'));
    const allowHeaders = response.headers.get('Access-Control-Allow-Headers');

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://custom.example');
    expect(allowHeaders).toContain('A2A-Version');
    expect(allowHeaders).toContain('x-mastra-client-type');
    expect(allowHeaders).toContain('x-custom-header');
  });

  it('uses route-specific CORS only for matching methods', async () => {
    const mastra = new Mastra({
      server: {
        apiRoutes: [
          registerApiRoute('/custom/webhook', {
            method: 'GET',
            handler: c => c.json({ ok: true }),
            requiresAuth: false,
            cors: {
              origin: ['https://custom.example'],
              credentials: true,
            },
          }),
        ],
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });

    const response = await app.request(preflight('/custom/webhook', 'https://custom.example'));

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });

  it('serves the MCP Server Card with the CORS the extension requires, regardless of server.cors', async () => {
    const mastra = new Mastra({
      logger: false,
      server: {
        auth: new SimpleAuth({ tokens: { secret: { id: 'user-1' } } }),
        cors: { origin: ['https://app.example'], credentials: true },
        mcp: { path: '/assistant/mcp' },
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });
    const path = '/api/assistant/mcp/server-card';

    const response = await app.request(`http://localhost${path}`, { headers: { Origin: 'https://other.example' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    expect(response.headers.get('Access-Control-Expose-Headers')).toBe('ETag');

    const cardPreflight = await app.request(`http://localhost${path}`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://other.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'if-none-match',
      },
    });
    expect(cardPreflight.status).toBe(204);
    expect(cardPreflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(cardPreflight.headers.get('Access-Control-Allow-Methods')).toBe('GET');
    expect(cardPreflight.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type,If-None-Match');

    // The MCP endpoint itself keeps the configured CORS.
    const endpoint = await app.request(preflight('/api/assistant/mcp', 'https://other.example'));
    expect(endpoint.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it.each([
    ['the card is off', { card: false as const }],
    ['the MCP endpoint is off', { enabled: false as const }],
  ])('keeps the configured CORS on the card path when %s', async (_case, mcp) => {
    const mastra = new Mastra({
      logger: false,
      server: {
        auth: new SimpleAuth({ tokens: { secret: { id: 'user-1' } } }),
        cors: { origin: ['https://app.example'], credentials: true },
        mcp,
      },
    });
    const app = await createHonoServer(mastra, { tools: {} });
    const path = '/api/mcp/server-card';

    const cardPreflight = await app.request(`http://localhost${path}`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://other.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'if-none-match',
      },
    });
    expect(cardPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(cardPreflight.headers.get('Access-Control-Allow-Headers')).not.toBe('Content-Type,If-None-Match');

    const allowed = await app.request(`http://localhost${path}`, { headers: { Origin: 'https://app.example' } });
    expect(allowed.status).toBe(404);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example');
    expect(allowed.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });
});
