/* oxlint-disable no-restricted-imports -- exercise the public server and client together */
import { Mastra } from '@mastra/core';
import type { RequestContext } from '@mastra/core/request-context';
import { MASTRA_NORMALIZED_USER_KEY } from '@mastra/core/request-context';
import { HmacGrantSigner, Vault } from '@mastra/core/vault/ee';
import { MastraServer } from '@mastra/hono';
import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { MastraClient } from '../../../client-sdks/client-js/src/client';
import { VAULT_ROUTES } from '../../../packages/server/src/server/server-adapter/routes';

it('only exposes grant metadata and limits revocation to the authenticated tenant and owner', async () => {
  const vault = new Vault({ signer: new HmacGrantSigner([{ id: 'k', secret: 'k'.repeat(32) }]) });
  const app = new Hono();
  let user = '';
  let org = '';
  const mastra = new Mastra({
    vault,
    server: {
      apiRoutes: [...VAULT_ROUTES],
      middleware: async (c, next) => {
        const context: RequestContext = c.get('requestContext');
        if (user) context.set(MASTRA_NORMALIZED_USER_KEY, { id: user });
        if (org) context.set('organizationId', org);
        await next();
      },
    },
  });
  await new MastraServer({ app, mastra }).init();
  const client = new MastraClient({
    baseUrl: 'http://localhost',
    fetch: async (input, init) => app.request(new Request(input, init)),
  });
  expect((await app.request('/api/vault/grants')).status).toBe(401);
  user = 'alice';
  expect((await app.request('/api/vault/grants')).status).toBe(403);
  org = 'one';
  const data = { label: 'GitHub', hosts: ['api.github.com'] };
  const grant = await client.vault.grants.create({ ...data, token: 'private' });
  expect(grant).toEqual({ ...data, id: expect.any(String) });
  org = 'two';
  expect(await client.vault.grants.list()).toEqual({ grants: [] });
  org = 'one';
  user = 'bob';
  expect(await client.vault.grants.revoke({ grantId: grant.id })).toEqual({ revoked: false });
  user = 'alice';
  expect(await client.vault.grants.list()).toEqual({ grants: [grant] });
  expect(await client.vault.grants.revoke({ grantId: grant.id })).toEqual({ revoked: true });
  expect(await client.vault.grants.list()).toEqual({ grants: [] });
});
