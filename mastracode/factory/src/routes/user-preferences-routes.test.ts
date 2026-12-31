import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { RouteAuth } from './route.js';
import { userPreferencesRoutes } from './user-preferences-routes.js';

async function setup({ enabled = true }: { enabled?: boolean } = {}) {
  const seed = await createFactoryStorageForTests();
  const auth: RouteAuth = {
    enabled: () => enabled,
    ensureUser: async () => undefined,
    tenant: c => {
      const userId = c.req.header('x-user');
      return userId ? { orgId: c.req.header('x-org') ?? 'org-1', userId } : null;
    },
    isOrganizationAdmin: async () => false,
  };
  const app = new Hono();
  for (const route of userPreferencesRoutes({ auth, preferences: seed.preferences })) {
    if ('handler' in route) app.on(route.method, route.path, route.handler);
  }
  const request = (headers: Record<string, string>, body?: unknown) =>
    app.request('/web/config/preferences', {
      method: body === undefined ? 'GET' : 'PUT',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  return { request, preferences: seed.preferences };
}

describe('userPreferencesRoutes', () => {
  it('keeps each user in each organization apart', async () => {
    const { request } = await setup();

    expect((await request({ 'x-user': 'alice' }, { notifications: 'bell' })).status).toBe(200);
    expect(await (await request({ 'x-user': 'alice' })).json()).toEqual({ notifications: 'bell' });
    expect(await (await request({ 'x-user': 'bob' })).json()).toEqual({ notifications: 'off' });
    expect(await (await request({ 'x-user': 'alice', 'x-org': 'org-2' })).json()).toEqual({ notifications: 'off' });
  });

  it('rejects signed-out callers and bad bodies without writing', async () => {
    const { request, preferences } = await setup();

    expect((await request({})).status).toBe(401);
    expect((await request({}, { notifications: 'bell' })).status).toBe(401);
    expect((await request({ 'x-user': 'alice' }, { notifications: 'loud' })).status).toBe(400);
    expect((await request({ 'x-user': 'alice' }, '{not json')).status).toBe(400);
    expect(await preferences.get({ orgId: 'org-1', userId: 'alice' })).toEqual({ notifications: 'off' });
  });

  it('keeps one local preference when auth is off', async () => {
    const { request, preferences } = await setup({ enabled: false });

    expect((await request({}, { notifications: 'system' })).status).toBe(200);
    expect(await preferences.get({ orgId: 'local', userId: 'local' })).toEqual({ notifications: 'system' });
  });
});
