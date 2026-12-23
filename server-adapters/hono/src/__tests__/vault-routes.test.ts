import { Mastra } from '@mastra/core/mastra';
import { SimpleAuth } from '@mastra/core/server';
import { InMemoryStore } from '@mastra/core/storage';
import { HmacGrantSigner, LocalEncryption, Vault } from '@mastra/core/vault/ee';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { MastraServer } from '../index';

const PATH = '/api/vault/requests/submit';

async function setup({ withVault, withAuth = true }: { withVault: boolean; withAuth?: boolean }) {
  const storage = new InMemoryStore();
  await storage.init();
  const vault = new Vault({
    orgId: 'o',
    storage: (await storage.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
  });
  const auth = new SimpleAuth({ tokens: { 'ada-token': { id: 'ada', name: 'Ada', role: 'admin' } } });
  const mastra = new Mastra({
    logger: false,
    ...(withVault ? { vault } : {}),
    ...(withAuth ? { server: { auth } } : {}),
  });
  const app = new Hono();
  await new MastraServer({ app: app as any, mastra, openapiPath: '/openapi.json' }).init();

  const { ticket } = await vault.requests.create(
    { orgId: 'o', principal: { userId: 'ada', agentId: 'a' } },
    { label: 'Acme', hosts: ['api.acme.test'], fields: [{ name: 'token' }] },
  );
  const headers = { 'content-type': 'application/json' };
  const submit = (token?: string) =>
    app.request(PATH, {
      method: 'POST',
      headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers,
      body: JSON.stringify({ ticket, values: { token: 'secret' } }),
    });
  const mounted = app.routes.some(route => route.path === PATH);
  const documented = async () => {
    const response = await app.request('/api/openapi.json', { headers: { authorization: 'Bearer ada-token' } });
    expect(response.status).toBe(200);
    return '/vault/requests/submit' in (await response.json()).paths;
  };
  const inApiSchema = async () => {
    const response = await app.request('/api/system/api-schema', { headers: { authorization: 'Bearer ada-token' } });
    expect(response.status).toBe(200);
    const { routes } = (await response.json()) as { routes: { path: string }[] };
    return routes.some(route => route.path === '/vault/requests/submit');
  };
  return { submit, mounted, documented, inApiSchema };
}

describe('Vault routes', () => {
  it('are not mounted or documented without a Vault', async () => {
    const { submit, mounted, documented, inApiSchema } = await setup({ withVault: false });
    expect(mounted).toBe(false);
    expect(await documented()).toBe(false);
    expect(await inApiSchema()).toBe(false);
    expect((await submit('ada-token')).status).toBe(404);
  });

  it('are mounted and documented with a Vault, for signed-in users only', async () => {
    const { submit, mounted, documented, inApiSchema } = await setup({ withVault: true });
    expect(mounted).toBe(true);
    expect(await documented()).toBe(true);
    expect(await inApiSchema()).toBe(true);
    expect((await submit()).status).toBe(401);
    expect((await submit('wrong-token')).status).toBe(401);
    expect((await submit('ada-token')).status).toBe(200);
  });

  it('refuse everyone when the server has no auth', async () => {
    const { submit } = await setup({ withVault: true, withAuth: false });
    expect((await submit()).status).toBe(401);
  });
});
