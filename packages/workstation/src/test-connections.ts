import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';

/** A connection row the integrations API keeps; `resourceId` null is a project-wide connection. */
export interface ConnectionRow {
  id: string;
  integrationId: string;
  status: string;
  accountLabel: string | null;
  resourceId: string | null;
  /** In the organization but not linked to the project, until someone links it. */
  unlinked?: boolean;
}

export interface ConnectionControls {
  rows: Map<string, ConnectionRow>;
  /** METHOD /path?query of every connection request, no bodies or tokens. */
  requests(): string[];
  clearRequests(): void;
  /** The user finished the provider's consent for a pending connection. */
  complete(connectionId: string, accountLabel: string): void;
  /** Delays session creation until the returned function is called. */
  holdSessions(): () => void;
  /** Leaves pending connections unlisted until they finish, as the Platform can before the provider handshake lands. */
  hidePending(): void;
  /** Refuses changes through the integrations API until a recent sign-in, as the Platform does for an old CLI login. */
  requireRecentSignIn(required: boolean): void;
}

const catalog = [
  { id: 'linear', capabilities: {}, displayName: 'Linear', logoUrl: null, authType: 'oauth2' },
  { id: 'slack', capabilities: {}, displayName: 'Slack', logoUrl: null, authType: 'oauth2' },
  { id: 'github', capabilities: {}, displayName: 'GitHub', logoUrl: null, authType: 'oauth2' },
  { id: 'gmail', capabilities: {}, displayName: 'Gmail', logoUrl: null, authType: 'oauth2' },
];

/**
 * The Platform's connections, shaped like its two surfaces:
 *
 * - The integrations API at `/v2` (what `project.connect` calls): the catalog, the project's
 *   connections with their owners, connect and reconnect sessions, linking an organization
 *   connection, disconnects, and a credential route the workspace must never call.
 * - Managed agents' end-user connect routes behind the API bridge at
 *   `/v1/server/projects/:projectId/connect/*`: the owner is the signed-in user, or `agent:<id>`
 *   when that user names an agent; a project token without a user gets 400.
 */
export function mountConnections(
  app: Hono,
  options: {
    projectId: string;
    /** Tokens the integrations API accepts. */
    tokens: string[];
    /** Bearer token → signed-in user ID, or null for a project token with no user. */
    users: Record<string, string | null>;
    rows: ConnectionRow[];
  },
): ConnectionControls {
  const rows = new Map(options.rows.map(row => [row.id, { ...row }]));
  let requests: string[] = [];
  let sessionHold: Promise<void> | undefined;
  let pendingHidden = false;
  let signInRequired = false;
  const expiresAt = () => new Date(Date.now() + 30 * 60_000).toISOString();
  const vendorLink = (id: string) => `https://connect.example.test/oauth?session_token=tok_${id}`;
  const visible = (resource: string | null) =>
    [...rows.values()].filter(
      row =>
        !row.unlinked &&
        !(pendingHidden && row.status === 'pending') &&
        (row.resourceId === null || row.resourceId === resource),
    );
  const create = async (integrationId: string, resourceId: string | null) => {
    await sessionHold;
    const id = `conn-${integrationId}-${randomUUID().slice(0, 6)}`;
    rows.set(id, { id, integrationId, status: 'pending', accountLabel: null, resourceId });
    return id;
  };

  app.use('/v2/*', async (c, next) => {
    requests.push(`${c.req.method} ${c.req.path}${new URL(c.req.url).search}`);
    const token = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    if (!options.tokens.includes(token)) return c.json({ error: 'Unauthorized' }, 401);
    if (signInRequired && c.req.method !== 'GET')
      return c.json(
        {
          type: 'authorization_error',
          title: 'Forbidden',
          status: 403,
          code: 'confirmation_required',
          detail: 'Sign in again to continue: log in with the CLI again, or reconnect your MCP client.',
        },
        403,
      );
    return next();
  });
  app.get('/v2/integrations', c => c.json({ integrations: catalog }));
  // The organization's shared connections, linked to this project or not; end-user rows only on request.
  app.get('/v2/connections', c => {
    const provider = c.req.query('providerKey');
    return c.json({
      connections: [...rows.values()].filter(
        row => row.resourceId === null && (!provider || row.integrationId === provider),
      ),
    });
  });
  app.get('/v2/projects/:projectId/connections', c => {
    if (c.req.param('projectId') !== options.projectId) return c.json({ connections: [] });
    const resourceId = c.req.query('resourceId');
    // Like the integrations API: without a resourceId, every linked connection in the project,
    // end-user and agent-owned rows included; consumers keep the project-wide ones themselves.
    if (resourceId === undefined) return c.json({ connections: [...rows.values()].filter(row => !row.unlinked) });
    return c.json({ connections: visible(resourceId) });
  });
  app.post('/v2/projects/:projectId/integrations/:integrationId/connect-sessions', async c => {
    const integrationId = c.req.param('integrationId');
    if (!catalog.some(entry => entry.id === integrationId)) return c.json({ error: 'Unknown provider' }, 404);
    const id = await create(integrationId, null);
    return c.json({
      connectionId: id,
      integrationId,
      connectUrl: vendorLink(id),
      sessionToken: null,
      expiresAt: expiresAt(),
    });
  });
  app.post('/v2/connections/:id/reconnect-session', c => {
    const row = rows.get(c.req.param('id'));
    if (!row || row.resourceId !== null || row.unlinked) return c.json({ error: 'Not found' }, 404);
    if (row.status !== 'active' && row.status !== 'needs_reauth')
      return c.json({ error: `A ${row.status} connection cannot be reconnected` }, 409);
    row.status = 'pending';
    return c.json({
      connectionId: row.id,
      integrationId: row.integrationId,
      connectUrl: vendorLink(row.id),
      expiresAt: expiresAt(),
    });
  });
  app.post('/v2/projects/:projectId/connections/:id', c => {
    const row = rows.get(c.req.param('id'));
    if (!row || row.resourceId !== null) return c.json({ error: 'Not found' }, 404);
    delete row.unlinked;
    return c.body(null, 204);
  });
  app.get('/v2/connections/:id/connect-url', c => {
    const row = rows.get(c.req.param('id'));
    const owner = c.req.header('x-mastra-resource-id') ?? null;
    if (!row || row.status !== 'pending' || row.resourceId !== owner) return c.json({ error: 'Not found' }, 404);
    return c.json({ connectUrl: vendorLink(row.id), expiresAt: expiresAt() });
  });
  app.get('/v2/connections/:id/credentials', c => c.json({ error: 'The workspace must never read credentials' }, 403));
  app.delete('/v2/connections/:id', c => {
    const row = rows.get(c.req.param('id'));
    const owner = c.req.header('x-mastra-resource-id') ?? null;
    if (!row || row.resourceId !== owner) return c.json({ error: 'Not found' }, 404);
    rows.delete(row.id);
    return c.body(null, 204);
  });

  // Managed agents' end-user connect routes, as the API bridge serves them.
  const mount = `/v1/server/projects/${encodeURIComponent(options.projectId)}`;
  app.use(`${mount}/connect/*`, async (c, next) => {
    requests.push(`${c.req.method} ${c.req.path}${new URL(c.req.url).search}`);
    const token = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    if (!(token in options.users)) return c.json({ detail: 'Unauthorized' }, 401);
    const user = options.users[token];
    const agent = c.req.query('agent');
    const owner = user && agent ? `agent:${agent}` : user;
    if (!owner) return c.json({ title: 'Bad Request', detail: 'x-mastra-resource-id is required' }, 400);
    c.set('owner' as never, owner as never);
    return next();
  });
  const ownerOf = (c: { get: (key: never) => unknown }) => c.get('owner' as never) as string;
  const scope = (row: ConnectionRow) => (row.resourceId === null ? 'global' : 'user');
  app.get(`${mount}/connect/providers`, c =>
    c.json({
      providers: catalog.map(({ id, displayName, logoUrl, authType }) => ({ id, displayName, logoUrl, authType })),
    }),
  );
  app.get(`${mount}/connect/connections`, c =>
    c.json({
      connections: visible(ownerOf(c)).map(row => ({
        id: row.id,
        integrationId: row.integrationId,
        displayName: catalog.find(entry => entry.id === row.integrationId)?.displayName ?? null,
        logoUrl: null,
        status: row.status,
        accountLabel: row.accountLabel,
        scope: scope(row),
      })),
    }),
  );
  app.get(`${mount}/connect/connections/:id/status`, c => {
    const row = visible(ownerOf(c)).find(candidate => candidate.id === c.req.param('id'));
    return row
      ? c.json({ id: row.id, status: row.status, scope: scope(row) })
      : c.json({ error: { code: 'connection_not_found', message: 'Connection not found.' } }, 404);
  });
  app.get(`${mount}/connect/connections/:id/launch`, c => {
    const row = rows.get(c.req.param('id'));
    if (!row || row.status !== 'pending' || row.resourceId !== ownerOf(c))
      return c.json({ error: { code: 'connection_not_found', message: 'Connection not found.' } }, 404);
    return c.json({ sessionToken: `tok_${row.id}`, expiresAt: expiresAt() });
  });
  app.delete(`${mount}/connect/connections/:id`, c => {
    const row = visible(ownerOf(c)).find(candidate => candidate.id === c.req.param('id'));
    if (!row) return c.json({ error: { code: 'connection_not_found', message: 'Connection not found.' } }, 404);
    if (row.resourceId === null)
      return c.json(
        {
          error: { code: 'forbidden', message: 'Global connections cannot be disconnected from the end-user surface.' },
        },
        403,
      );
    rows.delete(row.id);
    return c.body(null, 204);
  });
  app.post(`${mount}/connect/:provider/sessions`, async c => {
    const integrationId = c.req.param('provider');
    if (!catalog.some(entry => entry.id === integrationId))
      return c.json({ error: { code: 'provider_not_found', message: 'Provider not available.' } }, 404);
    const owner = ownerOf(c);
    const id = await create(integrationId, owner);
    const agent = owner.startsWith('agent:') ? `?agent=${encodeURIComponent(owner.slice(6))}` : '';
    return c.json(
      {
        connectionId: id,
        integrationId,
        launchUrl: `/connect/connections/${encodeURIComponent(id)}/launch${agent}`,
        apiBaseUrl: null,
        expiresAt: expiresAt(),
      },
      201,
    );
  });

  return {
    rows,
    requests: () => [...requests],
    clearRequests() {
      requests = [];
    },
    complete(connectionId, accountLabel) {
      const row = rows.get(connectionId);
      if (row) Object.assign(row, { status: 'active', accountLabel });
    },
    hidePending() {
      pendingHidden = true;
    },
    requireRecentSignIn(required) {
      signInRequired = required;
    },
    holdSessions() {
      let resume = () => {};
      sessionHold = new Promise<void>(resolve => {
        resume = resolve;
      });
      return () => {
        sessionHold = undefined;
        resume();
      };
    },
  };
}
