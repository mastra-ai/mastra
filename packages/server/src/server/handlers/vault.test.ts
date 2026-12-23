import { hasPermission, resolvePermissions } from '@mastra/core/auth/ee';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { HmacGrantSigner, LocalEncryption, Vault } from '@mastra/core/vault/ee';
import { describe, expect, it } from 'vitest';
import { MASTRA_NORMALIZED_USER_KEY } from '../constants';
import { getEffectivePermission } from '../server-adapter/routes/permissions';
import { SUBMIT_VAULT_REQUEST_ROUTE } from './vault';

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
    orgId: 'o',
    storage: (await storage.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
  });
  const mastra = new Mastra({ logger: false, vault });
  const request = await vault.requests.create(
    { orgId: 'o', principal: { userId: 'u', agentId: 'a' } },
    { label: 'Acme', hosts: ['api.acme.test'], fields: [{ name: 'username', secret: false }, { name: 'password' }] },
  );
  const submit = (requestContext: RequestContext, extra = {}) =>
    (SUBMIT_VAULT_REQUEST_ROUTE as any).handler({ mastra, requestContext, ticket: request.ticket, values, ...extra });
  return { vault, submit };
}

describe('Vault credential submit route', () => {
  it('stores a submission as a grant without returning the values', async () => {
    const { vault, submit } = await setup();
    const done = await submit(as('u'));
    expect(done).toEqual({ grantId: expect.any(String), hosts: ['api.acme.test'] });
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toMatchObject([{ id: done.grantId }]);
    await expect(submit(as('u'))).rejects.toMatchObject({ status: 409 });
  });

  it('requires a user set by server auth', async () => {
    const { submit } = await setup();
    const forged = as();
    forged.set('user', { id: 'u' });
    await expect(submit(forged)).rejects.toMatchObject({ status: 401 });
  });

  it("reports another user's or a forged ticket as missing", async () => {
    const { vault, submit } = await setup();
    await expect(submit(as('mallory'))).rejects.toMatchObject({ status: 404 });
    await expect(submit(as('u'), { ticket: 'a.b.c' })).rejects.toMatchObject({ status: 404 });
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toHaveLength(0);
  });

  it('never echoes a refused value', async () => {
    const { submit } = await setup();
    for (const extra of [{ hosts: ['evil.test'] }, { values: { ...values, 'hunter2-field': 'hunter2' } }]) {
      const error = await submit(as('u'), extra).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 400 });
      expect(String(error.message)).not.toContain('hunter2');
    }
  });

  it('returns 404 when no Vault is configured', async () => {
    const { submit } = await setup();
    await expect(submit(as('u'), { mastra: new Mastra({ logger: false }) })).rejects.toMatchObject({ status: 404 });
  });

  it('can be answered by any role that can run the agent', () => {
    const permission = getEffectivePermission(SUBMIT_VAULT_REQUEST_ROUTE) as string;
    expect(permission).toBe('agents:execute');
    expect(hasPermission(resolvePermissions(['member']), permission)).toBe(true);
    expect(hasPermission(resolvePermissions(['viewer']), permission)).toBe(false);
  });
});
