/** @license Mastra Enterprise License - see ee/LICENSE */
import { MastraConnectProvider } from '@mastra/connect';
import { Hono } from 'hono';
import { createVaultBindingTests } from './index';

createVaultBindingTests({
  name: 'Mastra Connect',
  setup: async ({ listen, orgId, userId }) => {
    const api = new Hono();
    const accessToken = crypto.randomUUID();
    const secret = crypto.randomUUID();
    const account = { id: 'conn_1', integrationId: 'github', resourceId: userId, status: 'active' };
    api.use('*', async (c, next) => {
      if (
        c.req.header('authorization') !== `Bearer ${accessToken}` ||
        c.req.header('x-mastra-resource-id') !== userId
      ) {
        return c.text('Unauthorized', 401);
      }
      await next();
    });
    api.get('/v2/projects/project_1/connections', c =>
      c.json({ connections: c.req.query('resourceId') === userId ? [account] : [] }),
    );
    api.get(`/v2/connections/${account.id}/credentials`, c =>
      c.json({ type: 'oauth2', accessToken: secret, expiresAt: null }),
    );
    const connect = new MastraConnectProvider({
      orgId,
      projectId: 'project_1',
      accessToken,
      baseUrl: await listen(api),
    });
    const connection = await connect.getConnection({ connectionId: account.id, userId });
    const host = 'api.github.com';
    return { host, secret, grant: { connection, hosts: [host] }, options: { connections: [connect] } };
  },
});
