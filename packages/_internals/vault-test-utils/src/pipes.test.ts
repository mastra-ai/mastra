/** @license Mastra Enterprise License - see ee/LICENSE */
import { WorkOSPipesProvider } from '@mastra/auth-workos';
import { WorkOS } from '@workos-inc/node';
import { Hono } from 'hono';
import { createVaultBindingTests } from './index';

createVaultBindingTests({
  name: 'WorkOS Pipes',
  setup: async ({ listen, orgId, userId }) => {
    const api = new Hono();
    const secret = crypto.randomUUID();
    const apiKey = `sk_test_${crypto.randomUUID()}`;
    const connectionId = 'acct_1';
    api.use('*', async (c, next) => {
      if (c.req.header('authorization') !== `Bearer ${apiKey}`) return c.text('Unauthorized', 401);
      await next();
    });
    api.get(`/user_management/users/${userId}/connected_accounts/github`, c => {
      const query = c.req.query();
      if (
        query.organization_id !== orgId ||
        query.connected_account_id !== connectionId ||
        query.supports_multiple_connections !== 'true'
      )
        return c.notFound();
      return c.json({
        object: 'connected_account',
        id: connectionId,
        user_id: userId,
        organization_id: orgId,
        state: 'connected',
        scopes: [],
      });
    });
    api.post('/data-integrations/github/token', async c => {
      const body = await c.req.json();
      if (
        body.organization_id !== orgId ||
        body.user_id !== userId ||
        body.connected_account_id !== connectionId ||
        body.supports_multiple_connections !== true
      )
        return c.notFound();
      return c.json({ active: true, access_token: { access_token: secret, scopes: [], missing_scopes: [] } });
    });
    const endpoint = new URL(await listen(api));
    const workos = new WorkOS(apiKey, { clientId: 'client_test', apiHostname: endpoint.host, https: false });
    const pipes = new WorkOSPipesProvider({ orgId, integration: 'github', workos });
    const connection = await pipes.getConnection({ userId, connectionId });
    const host = 'api.github.com';
    return { host, secret, grant: { connection, hosts: [host] }, options: { connections: [pipes] } };
  },
});
