import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { HmacGrantSigner, LocalEncryption, Vault } from '@mastra/core/vault/ee';
import { describe, expect, it } from 'vitest';
import { MASTRA_NORMALIZED_USER_KEY } from '../constants';
import { getEffectivePermission } from '../server-adapter/routes/permissions';
import { DECLINE_VAULT_REQUEST_ROUTE, GET_VAULT_REQUEST_ROUTE, SUBMIT_VAULT_REQUEST_ROUTE } from './vault';

const values = { username: 'octo', password: 'hunter2-secret' };

function as(userId?: string) {
  const requestContext = new RequestContext();
  if (userId) requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: userId });
  return requestContext;
}

async function setup() {
  const storage = new InMemoryStore();
  await storage.init();
  const vault = new Vault({
    storage: (await storage.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
  });
  const mastra = new Mastra({ logger: false, vault });
  const request = await vault.requests.create(
    { orgId: 'o', principal: { userId: 'u', agentId: 'a' } },
    { label: 'Acme', hosts: ['api.acme.test'], fields: [{ name: 'username', secret: false }, { name: 'password' }] },
  );
  const call = (route: any, requestContext: RequestContext, extra = {}) =>
    route.handler({ mastra, requestContext, requestId: request.id, ...extra });
  return { vault, call };
}

describe('Vault credential request routes', () => {
  it('stores a submission as a grant without returning the values', async () => {
    const { vault, call } = await setup();
    expect(await call(GET_VAULT_REQUEST_ROUTE, as('u'))).toMatchObject({ status: 'pending', hosts: ['api.acme.test'] });

    const done = await call(SUBMIT_VAULT_REQUEST_ROUTE, as('u'), { values });
    expect(done.status).toBe('fulfilled');
    expect(JSON.stringify(done)).not.toContain('hunter2');
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toMatchObject([{ id: done.grantId }]);

    await expect(call(SUBMIT_VAULT_REQUEST_ROUTE, as('u'), { values })).rejects.toMatchObject({ status: 409 });
  });

  it('requires a user set by server auth', async () => {
    const { call } = await setup();
    const forged = as();
    forged.set('user', { id: 'u' });
    for (const route of [GET_VAULT_REQUEST_ROUTE, SUBMIT_VAULT_REQUEST_ROUTE, DECLINE_VAULT_REQUEST_ROUTE]) {
      await expect(call(route, forged, { values })).rejects.toMatchObject({ status: 401 });
    }
  });

  it("reports another user's request as missing", async () => {
    const { vault, call } = await setup();
    for (const route of [GET_VAULT_REQUEST_ROUTE, SUBMIT_VAULT_REQUEST_ROUTE, DECLINE_VAULT_REQUEST_ROUTE]) {
      await expect(call(route, as('mallory'), { values })).rejects.toMatchObject({ status: 404 });
    }
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toHaveLength(0);
  });

  it('refuses hosts that were not requested', async () => {
    const { call } = await setup();
    await expect(call(SUBMIT_VAULT_REQUEST_ROUTE, as('u'), { values, hosts: ['evil.test'] })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('declines, and then refuses a submission', async () => {
    const { call } = await setup();
    expect((await call(DECLINE_VAULT_REQUEST_ROUTE, as('u'))).status).toBe('declined');
    await expect(call(SUBMIT_VAULT_REQUEST_ROUTE, as('u'), { values })).rejects.toMatchObject({ status: 409 });
  });

  it('returns 404 when no Vault is configured', async () => {
    await expect(
      (GET_VAULT_REQUEST_ROUTE as any).handler({
        mastra: new Mastra({ logger: false }),
        requestContext: as('u'),
        requestId: 'x',
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('uses one permission for submit and decline', () => {
    expect(getEffectivePermission(SUBMIT_VAULT_REQUEST_ROUTE)).toBe('vault:write');
    expect(getEffectivePermission(DECLINE_VAULT_REQUEST_ROUTE)).toBe('vault:write');
  });
});
