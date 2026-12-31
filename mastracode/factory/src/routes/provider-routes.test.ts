import { MastraCodeGateway } from '@mastra/code-sdk/agents/mastracode-gateway';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { ProviderRoutes } from './config.js';
import type { RouteAuth } from './route.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

async function setup(
  controllerOptions: { gatewayServedByHost?: boolean; withGatewayModel?: boolean } = {},
  fetchPlatformAsUser?: RouteAuth['fetchPlatformAsUser'],
) {
  const seed = await createFactoryStorageForTests();
  const { withGatewayModel, ...catalogOptions } = controllerOptions;
  const controller = {
    listAvailableModels: async () => [
      { id: 'anthropic/claude-fable-5', modelName: 'claude-fable-5', provider: 'anthropic', hasApiKey: false },
      ...(withGatewayModel ? [{ id: 'mastra/gpt-4o', modelName: 'gpt-4o', provider: 'mastra', hasApiKey: true }] : []),
    ],
    ...catalogOptions,
  };
  const app = new Hono<{ Variables: { factoryAuthUser: { workosId: string; organizationId: string } } }>();
  app.use('*', async (c, next) => {
    c.set('factoryAuthUser', { workosId: 'user-a', organizationId: 'org1' });
    await next();
  });
  mountApiRoutes(
    app,
    new ProviderRoutes({
      auth: fetchPlatformAsUser ? { ...fakeRouteAuth(), fetchPlatformAsUser } : fakeRouteAuth(),
      controller,
      modelCredentials: seed.credentials,
    }).routes(),
  );
  return { app, seed };
}

describe('ProviderRoutes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serves providers and saves and removes a key without the rest of config', async () => {
    const { app, seed } = await setup();

    const listed = await app.request('/web/config/providers');
    expect(listed.status).toBe(200);
    const body: { providers: { provider: string }[] } = await listed.json();
    expect(body.providers.map(p => p.provider)).toContain('anthropic');

    const put = await app.request('/web/config/providers/anthropic/key', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'sk-test' }),
    });
    expect(put.status).toBe(200);
    expect(await seed.credentials.listCredentials('org1', 'user-a')).toHaveLength(1);

    const del = await app.request('/web/config/providers/anthropic/key', { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await seed.credentials.listCredentials('org1', 'user-a')).toHaveLength(0);
  });

  it('lists no Gateway when the host serves it, without asking the Gateway', async () => {
    const { app } = await setup({ gatewayServedByHost: true });
    const realFetch = globalThis.fetch;
    let gatewayCalls = 0;
    globalThis.fetch = async (input, init) => {
      gatewayCalls += 1;
      return realFetch(input, init);
    };
    try {
      const body: { providers: { provider: string }[] } = await (await app.request('/web/config/providers')).json();
      expect(body.providers.map(p => p.provider)).toEqual(['anthropic']);
      expect(gatewayCalls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('leaves out a Gateway row the catalog lists when the host serves Gateway', async () => {
    const { app } = await setup({ gatewayServedByHost: true, withGatewayModel: true });

    const body: { providers: { provider: string }[] } = await (await app.request('/web/config/providers')).json();
    expect(body.providers.map(p => p.provider)).toEqual(['anthropic']);
  });

  it('serves the Mastra Gateway connect it can advertise', async () => {
    const { app } = await setup();

    const res = await app.request('/web/config/providers/mastra/connect', { method: 'POST' });
    expect(res.status).not.toBe(404);
  });
  it("connects Mastra Gateway with the caller's account and stores the key for them", async () => {
    vi.spyOn(MastraCodeGateway, 'getMastraGatewayApiKey').mockReturnValue(undefined);
    const fetchPlatformAsUser: NonNullable<RouteAuth['fetchPlatformAsUser']> = async (_c, path, init) => {
      if (path === '/auth/me')
        return Response.json({ user: { email: 'a@example.com' }, organizationId: 'org1', role: 'admin' });
      if (path === '/gateway/projects/provision' && init?.method === 'POST') {
        return Response.json({ apiKey: 'msk_factory' }, { status: 201 });
      }
      return new Response(null, { status: 404 });
    };
    const { app, seed } = await setup({}, fetchPlatformAsUser);

    const res = await app.request('/web/config/providers/mastra/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'user' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, provider: { provider: 'mastra', source: 'stored-user' } });
    const stored = await seed.credentials.listCredentials('org1', 'user-a');
    expect(stored).toMatchObject([
      { provider: 'mastra-gateway', scope: 'user', credential: { type: 'api_key', key: 'msk_factory' } },
    ]);
  });

  it('serves the Gateway credits the provider list links to', async () => {
    const fetchPlatformAsUser: NonNullable<RouteAuth['fetchPlatformAsUser']> = async (_c, path) => {
      if (path === '/auth/me')
        return Response.json({ user: { email: 'a@example.com' }, organizationId: 'org1', role: 'admin' });
      if (path === '/billing/customer') return Response.json({ customer: { balances: {} } });
      return new Response(null, { status: 404 });
    };
    const { app } = await setup({}, fetchPlatformAsUser);

    const res = await app.request('/web/config/providers/mastra/credits');
    expect(res.status).toBe(200);
  });
});
