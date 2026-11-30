import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { factoryToolsRoutes } from './factory-tools-routes.js';
import type { RouteAuth } from './route.js';

async function setup() {
  const seed = await createFactoryStorageForTests();
  const project = await seed.projects.create({ orgId: 'org-1', userId: 'alice', input: { name: 'Acme' } });
  let admin = true;
  const auth: RouteAuth = {
    enabled: () => true,
    ensureUser: async () => undefined,
    tenant: c => ({ orgId: c.req.header('x-org') ?? 'org-1', userId: 'alice' }),
    isOrganizationAdmin: async () => admin,
  };
  const app = new Hono();
  for (const route of factoryToolsRoutes({ auth, projects: seed.projects })) {
    if ('handler' in route) app.on(route.method, route.path, route.handler);
  }
  const path = `/web/factory/projects/${project.id}/tools`;
  const put = (ids: string[]) =>
    app.request(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectConnectionIds: ids }),
    });
  return { app, path, put, seed, setAdmin: (value: boolean) => (admin = value) };
}

describe('factoryToolsRoutes', () => {
  it('saves the Factory connections and reads them back, deduped', async () => {
    const { app, path, put } = await setup();
    expect(await (await app.request(path)).json()).toEqual({ connectConnectionIds: [] });
    expect((await put(['conn_a', 'conn_b', 'conn_a'])).status).toBe(200);
    expect(await (await app.request(path)).json()).toEqual({ connectConnectionIds: ['conn_a', 'conn_b'] });
  });

  it('lets only admins change them', async () => {
    const { put, setAdmin } = await setup();
    setAdmin(false);
    expect((await put(['conn_a'])).status).toBe(403);
  });

  it('answers 404 for a project in another organization', async () => {
    const { app, path } = await setup();
    expect((await app.request(path, { headers: { 'x-org': 'org-2' } })).status).toBe(404);
  });

  it('answers 404 for a malformed project id on GET and PUT', async () => {
    const { app, seed } = await setup();
    const get = vi.spyOn(seed.projects, 'get');
    const path = '/web/factory/projects/not-a-uuid/tools';
    expect((await app.request(path)).status).toBe(404);
    const put = await app.request(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectConnectionIds: ['conn_a'] }),
    });
    expect(put.status).toBe(404);
    expect(get).not.toHaveBeenCalled();
  });
});
