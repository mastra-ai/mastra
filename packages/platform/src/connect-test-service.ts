import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { userConnectRoutes } from '@mastra/connect';
import { Hono } from 'hono';
import type { Handler } from 'hono';

/** A connection row the integrations API keeps: owned by an end-user resource, or global when `resourceId` is null. */
export interface StandInConnection {
  id: string;
  integrationId: string;
  status: string;
  accountLabel: string | null;
  resourceId: string | null;
}

/**
 * The Platform pieces behind a managed agent's end-user Connect routes, on one loopback server:
 *
 * - The integrations API (`/v2`): the catalog, project connections with their owners, connect
 *   sessions, the launch gate's connect link, and disconnects. Owned rows are only reachable with a
 *   matching `x-mastra-resource-id`, as the Platform enforces.
 * - The API bridge at `/v1/server/projects/:projectId/connect/*`, serving `@mastra/connect`'s real
 *   `userConnectRoutes` the way managed agents does: the owner comes from the signed-in user, or
 *   `agent:<id>` when a signed-in user names an agent; a project token without a user must name one
 *   in the resource header, else 400. Launch links come back relative to the project mount, and an
 *   agent's link names the agent.
 */
export async function startConnectStandIn(options: {
  projectId: string;
  /** Bearer token → signed-in user id, or null for a project token with no user. */
  tokens: Record<string, string | null>;
  connections?: StandInConnection[];
}) {
  const platformToken = `platform-${randomUUID()}`;
  const connections = new Map((options.connections ?? []).map(row => [row.id, { ...row }]));
  const requests: string[] = [];
  const app = new Hono();
  let origin = '';
  const catalog = [
    { id: 'linear', capabilities: {}, displayName: 'Linear', logoUrl: null, authType: 'oauth2' },
    { id: 'slack', capabilities: {}, displayName: 'Slack', logoUrl: null, authType: 'oauth2' },
    { id: 'github', capabilities: {}, displayName: 'GitHub', logoUrl: null, authType: 'oauth2' },
  ];
  const owns = (row: StandInConnection, resource: string | undefined) => row.resourceId === (resource ?? null);

  app.use('*', async (c, next) => {
    requests.push(`${c.req.method} ${c.req.path}${new URL(c.req.url).search}`);
    return next();
  });

  // —— the integrations API ——
  app.use('/v2/*', async (c, next) =>
    c.req.header('authorization') === `Bearer ${platformToken}` ? next() : c.json({ error: 'Unauthorized' }, 401),
  );
  app.get('/v2/integrations', c => c.json({ integrations: catalog }));
  app.get('/v2/projects/:projectId/integration-settings', c => c.json({ endUserProviders: null }));
  app.get('/v2/projects/:projectId/connections', c => {
    const resource = c.req.query('resourceId');
    const rows = [...connections.values()].filter(
      row => row.resourceId === null || (resource !== undefined && row.resourceId === resource),
    );
    return c.json({ connections: rows });
  });
  app.post('/v2/projects/:projectId/integrations/:integrationId/connect-sessions', async c => {
    const { resourceId } = (await c.req.json().catch(() => ({}))) as { resourceId?: string };
    const id = `conn_${randomUUID().slice(0, 8)}`;
    const integrationId = c.req.param('integrationId');
    connections.set(id, { id, integrationId, status: 'pending', accountLabel: null, resourceId: resourceId ?? null });
    return c.json({
      connectionId: id,
      integrationId,
      // A resource-scoped session's link is a capability served only by the launch gate.
      connectUrl: resourceId ? null : `https://connect.example.test/oauth?session_token=tok_${id}`,
      sessionToken: null,
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
  });
  app.get('/v2/connections/:id/connect-url', c => {
    const row = connections.get(c.req.param('id'));
    if (!row || row.status !== 'pending' || !owns(row, c.req.header('x-mastra-resource-id')))
      return c.json({ error: 'not found' }, 404);
    return c.json({
      connectUrl: `https://connect.example.test/oauth?session_token=tok_${row.id}`,
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
  });
  app.delete('/v2/connections/:id', c => {
    const row = connections.get(c.req.param('id'));
    if (!row || !owns(row, c.req.header('x-mastra-resource-id'))) return c.json({ error: 'not found' }, 404);
    connections.delete(row.id);
    return c.body(null, 204);
  });

  // —— the API bridge to managed agents' end-user connect routes ——
  app.all('/v1/server/projects/:projectId/connect/*', async c => {
    const auth = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    if (!(auth in options.tokens)) return c.json({ detail: 'Unauthorized' }, 401);
    if (c.req.param('projectId') !== options.projectId) return c.json({ detail: 'Project not found' }, 404);
    const userId = options.tokens[auth];
    const agentId = c.req.query('agent');
    const resourceId = userId && agentId ? `agent:${agentId}` : (userId ?? c.req.header('x-mastra-resource-id'));
    if (!resourceId) return c.json({ title: 'Bad Request', detail: 'x-mastra-resource-id is required' }, 400);
    const mount = `/v1/server/projects/${encodeURIComponent(options.projectId)}`;
    const router = new Hono();
    for (const route of userConnectRoutes({
      basePath: `${mount}/connect`,
      projectId: options.projectId,
      client: { projectId: options.projectId, accessToken: platformToken, baseUrl: origin },
      resourceId: () => resourceId,
    })) {
      if ('handler' in route && !('_mastraSchemaRoute' in route))
        router.on(route.method, route.path, route.handler as Handler);
    }
    const response = await router.fetch(c.req.raw);
    if (c.req.method !== 'POST' || !response.ok) return response;
    const session = (await response.json()) as { launchUrl: string };
    let launchUrl = session.launchUrl;
    if (resourceId.startsWith('agent:'))
      launchUrl += `${launchUrl.includes('?') ? '&' : '?'}agent=${encodeURIComponent(agentId!)}`;
    if (launchUrl.startsWith(`${mount}/`)) launchUrl = launchUrl.slice(mount.length);
    return c.json({ ...session, launchUrl }, response.status as 201);
  });

  const server = await new Promise<ServerType>(done => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => done(s));
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: origin,
    requests,
    connections,
    /** The user finished the provider's consent for a pending connection. */
    complete(connectionId: string, accountLabel: string) {
      const row = connections.get(connectionId);
      if (row) Object.assign(row, { status: 'active', accountLabel });
    },
    close: () => new Promise<void>(done => server.close(() => done())),
  };
}
