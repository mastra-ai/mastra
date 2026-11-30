import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { ProviderRoutes } from './config.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

async function setup() {
  const seed = await createFactoryStorageForTests();
  const controller = {
    listAvailableModels: async () => [
      { id: 'anthropic/claude-fable-5', modelName: 'claude-fable-5', provider: 'anthropic', hasApiKey: false },
    ],
  };
  const app = new Hono<{ Variables: { factoryAuthUser: { workosId: string; organizationId: string } } }>();
  app.use('*', async (c, next) => {
    c.set('factoryAuthUser', { workosId: 'user-a', organizationId: 'org1' });
    await next();
  });
  mountApiRoutes(
    app,
    new ProviderRoutes({ auth: fakeRouteAuth(), controller, modelCredentials: seed.credentials }).routes(),
  );
  return { app, seed };
}

describe('ProviderRoutes', () => {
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
});
