/**
 * Mastra `apiRoutes` that let the Factory SPA connect and reconnect
 * Platform-managed provider accounts without leaving Factory, and list the
 * Platform project connections whose Mastra Connect tools sessions get.
 *
 * The browser cannot talk to the integrations service itself — it has no
 * Platform session — so these routes mint Nango connect/reconnect sessions
 * server-side with the deploy's machine credentials
 * (`MASTRA_PLATFORM_ACCESS_TOKEN`/`MASTRA_PLATFORM_SECRET_KEY`) and hand the
 * short-lived session token back to the SPA, which drives the provider's
 * OAuth popup headlessly via `@nangohq/frontend`. Gating mirrors the
 * Platform's own rule for these providers: a signed-in organization member
 * (org:write parity with Linear), unless a provider is admin-only.
 */

import type { ConnectClient } from '@mastra/connect';
import { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';

import type { Context } from 'hono';
import { z } from 'zod';
import { loose } from '../../../routes/route.js';
import type { RouteAuth } from '../../../routes/route.js';
import type { PlatformConnectBinding } from '../foundation/connect-binding.js';
import { logPlatformWarn } from '../logging.js';
import { platformErrorMessage, platformErrorStatus } from '../platform-connect.js';
import { connectToolExclusion, offersSessionTools } from './session-tools.js';

type RouteContext = Context;

/**
 * Optional connect-session body. `params` are connection settings the form
 * collected, such as a self-hosted GitLab instance's `hostname`; the platform
 * requires some of them before it mints the session.
 */
const connectSessionBodySchema = z.object({ params: z.record(z.string(), z.string()).optional() });

/**
 * One provider the Factory SPA may connect through these routes. Platform
 * integrations register their own providers, so the route family only serves
 * providers whose integration is installed.
 */
export interface PlatformConnectProviderRegistration {
  /** SPA-facing provider slug, the `:provider` path segment. */
  provider: string;
  /** Platform integration id used to mint connect sessions. */
  integrationId: string;
  /** Connection `integrationId` variants that belong to this provider. */
  connectionIntegrationIds: readonly string[];
  /** The owning integration's Connect plumbing. */
  binding: PlatformConnectBinding;
  /**
   * Connection settings a reconnect must keep, such as a self-hosted
   * instance's hostname. The reconnect session returns them so the form
   * submits them unchanged instead of asking for them again.
   */
  reconnectParams?: (connectionId: string) => Promise<Record<string, string>>;
  /** Runs once a session for a new connection is minted, with the Factory org that started it. */
  onConnectSession?: (input: { orgId: string; connectionId: string }) => Promise<void>;
  /**
   * Only an organization admin may connect or reconnect: one connection serves
   * the whole org. Absent: any signed-in member may.
   */
  organizationAdminOnly?: boolean;
  /**
   * Of `connectionIds`, the ones this org may list and reconnect. Absent:
   * every connection of the project's, which every org on the Factory shares.
   */
  orgConnections?: (input: { orgId: string; connectionIds: readonly string[] }) => Promise<ReadonlySet<string>>;
}

/** An integration that registers providers with the platform connect routes. */
export interface PlatformConnectProviderSource {
  platformConnectProviders(): PlatformConnectProviderRegistration[];
}

export function isPlatformConnectProviderSource(value: unknown): value is PlatformConnectProviderSource {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<PlatformConnectProviderSource>).platformConnectProviders === 'function'
  );
}

interface ProjectConnectionRow {
  id: string;
  integrationId: string;
  status: string;
  accountLabel?: string | null;
}

interface CatalogEntry {
  id: string;
  displayName?: string | null;
  logoUrl?: string | null;
}

export interface BuildPlatformConnectRoutesOptions {
  auth: RouteAuth;
  providers: readonly PlatformConnectProviderRegistration[];
}

export interface ConnectToolsSource {
  client: ConnectClient;
  projectId: string;
  /**
   * `default`: sessions get Factory's own Connect tools for this project.
   * `custom`: the Factory's `tools` option sets session tools, and may or may
   * not include these connections.
   */
  toolsSource: 'default' | 'custom';
  /**
   * Resolves the tools a session started by this request would get from
   * `toolsSource`: the project's Connect tools before Factory's filters for
   * `default`, or what the `tools` option returns for `custom`. Rejects when
   * they can't be resolved.
   */
  resolveTools: (args: { requestContext: RequestContext }) => Promise<Record<string, unknown>>;
}

/** One tool as Settings › Tools lists it. */
export interface ListedConnectTool {
  name: string;
  description: string | null;
  /** The tool pauses the run until someone approves each call. */
  requiresApproval: boolean;
  /** Factory leaves this default Connect tool out of sessions: its name says it deletes or archives. */
  excluded?: 'destructive';
}

/** The one piece of setup the Factory lacks to list its project's connections. */
export type ConnectToolsSetupMissing = 'no_credentials' | 'no_project_id';

const MISSING_SETUP_MESSAGES: Record<ConnectToolsSetupMissing, string> = {
  no_credentials:
    'This Factory has no Mastra Platform credentials. Set MASTRA_PLATFORM_SECRET_KEY or MASTRA_PLATFORM_ACCESS_TOKEN.',
  no_project_id: 'This Factory has Mastra Platform credentials but no MASTRA_PROJECT_ID.',
};

async function resolveOrgTenant(
  c: RouteContext,
  auth: RouteAuth,
): Promise<{ tenant: { orgId: string; userId: string } } | { response: Response }> {
  if (!auth.enabled()) {
    return { response: c.json({ error: 'auth_disabled', message: 'Factory auth is not enabled.' }, 403) };
  }
  await auth.ensureUser(c);
  const tenant = auth.tenant(c);
  if (!tenant) return { response: c.json({ error: 'unauthorized' }, 401) };
  if (!tenant.orgId) {
    return {
      response: c.json(
        {
          error: 'organization_required',
          message: 'Provider connections require an organization. Personal accounts cannot connect providers.',
        },
        403,
      ),
    };
  }
  return { tenant: { orgId: tenant.orgId, userId: tenant.userId } };
}

function providerFromParam(
  c: RouteContext,
  providers: ReadonlyMap<string, PlatformConnectProviderRegistration>,
): PlatformConnectProviderRegistration | null {
  const provider = c.req.param('provider');
  return provider ? (providers.get(provider) ?? null) : null;
}

function platformError(c: RouteContext, err: unknown) {
  const status = platformErrorStatus(err);
  if (status === 409) {
    return c.json({ error: 'session_pending', message: platformErrorMessage(err) }, 409);
  }
  if (status === 403) {
    return c.json({ error: 'platform_forbidden', message: platformErrorMessage(err) }, 403);
  }
  return c.json({ error: 'platform_request_failed', message: platformErrorMessage(err) }, 502);
}

/**
 * Lists the Platform project's connections for Settings › Tools whenever the
 * Factory has Platform credentials and `MASTRA_PROJECT_ID`, whatever its
 * `tools` option. `toolsSource` tells the panel whether sessions get these
 * connections by default or only through the Factory's own `tools` code.
 */
export function buildConnectToolsRoute(
  auth: RouteAuth,
  source: ConnectToolsSource | { missing: ConnectToolsSetupMissing },
): ApiRoute {
  return registerApiRoute('/web/integrations/platform/connect-tools', {
    method: 'GET',
    requiresAuth: false,
    handler: async rawContext => {
      const c = loose(rawContext);
      if (auth.enabled()) {
        await auth.ensureUser(c);
        if (!auth.tenant(c)) return c.json({ error: 'unauthorized' }, 401);
      }
      if ('missing' in source) {
        // `connect_tools_off` stays the code so settings pages from older CLIs still read it.
        return c.json(
          { error: 'connect_tools_off', reason: source.missing, message: MISSING_SETUP_MESSAGES[source.missing] },
          404,
        );
      }
      const { client, projectId, toolsSource } = source;
      try {
        const [listed, catalog] = await Promise.all([
          client.request<{ connections: ProjectConnectionRow[] }>(
            'GET',
            `/v2/projects/${encodeURIComponent(projectId)}/connections`,
          ),
          client.request<{ integrations: CatalogEntry[] }>('GET', '/v2/integrations').catch((error: unknown) => {
            console.warn(
              `MastraFactory: listing connections without provider names; the Platform catalog failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return { integrations: [] };
          }),
        ]);
        const entries = new Map(catalog.integrations.map(entry => [entry.id, entry]));
        const connections = listed.connections
          .filter(connection => offersSessionTools(connection.integrationId))
          .map(connection => {
            const entry = entries.get(connection.integrationId);
            return {
              id: connection.id,
              integrationId: connection.integrationId,
              providerName: entry?.displayName ?? connection.integrationId,
              logoUrl: entry?.logoUrl ?? null,
              accountLabel: connection.accountLabel ?? null,
              status: connection.status,
            };
          })
          .sort((a, b) => a.providerName.localeCompare(b.providerName));
        return c.json({ projectId, toolsSource, connections });
      } catch (err) {
        return platformError(c, err);
      }
    },
  });
}

function listedTool(name: string, tool: unknown, toolsSource: ConnectToolsSource['toolsSource']): ListedConnectTool[] {
  // Factory filters only its default Connect tools; a `tools` option reaches sessions as written.
  const exclusion = toolsSource === 'default' ? connectToolExclusion(name) : undefined;
  // GitHub and GitLab connections aren't listed, so neither are their tools.
  if (exclusion === 'source_control') return [];
  const { description, requireApproval } = (tool ?? {}) as { description?: unknown; requireApproval?: unknown };
  return [
    {
      name,
      description: typeof description === 'string' && description.trim() ? description.trim() : null,
      requiresApproval: requireApproval === true,
      ...(exclusion ? { excluded: exclusion } : {}),
    },
  ];
}

/**
 * Lists the tools sessions get from the Connect tools source, as the signed-in
 * caller's session would resolve them, for the tool lists in Settings › Tools.
 */
export function buildConnectToolListRoute(
  auth: RouteAuth,
  source: ConnectToolsSource | { missing: ConnectToolsSetupMissing },
): ApiRoute {
  return registerApiRoute('/web/integrations/platform/connect-tools/tools', {
    method: 'GET',
    requiresAuth: false,
    handler: async rawContext => {
      const c = loose(rawContext);
      if (auth.enabled()) {
        await auth.ensureUser(c);
        if (!auth.tenant(c)) return c.json({ error: 'unauthorized' }, 401);
      }
      if ('missing' in source) {
        return c.json(
          { error: 'connect_tools_off', reason: source.missing, message: MISSING_SETUP_MESSAGES[source.missing] },
          404,
        );
      }
      const { toolsSource, resolveTools } = source;
      const requestContext = (c.get('requestContext' as never) as RequestContext | undefined) ?? new RequestContext();
      try {
        const resolved = await resolveTools({ requestContext });
        const tools = Object.entries(resolved)
          .flatMap(([name, tool]) => listedTool(name, tool, toolsSource))
          .sort((a, b) => a.name.localeCompare(b.name));
        return c.json({ toolsSource, tools });
      } catch (err) {
        return c.json(
          {
            error: 'tools_unavailable',
            message: `Couldn't resolve the tools: ${err instanceof Error ? err.message : String(err)}`,
          },
          502,
        );
      }
    },
  });
}

/** The provider's connections in the project listing that the org may see. */
async function providerConnections(provider: PlatformConnectProviderRegistration, orgId: string) {
  const listed = (await provider.binding.listConnections({ fresh: true })).filter(connection =>
    provider.connectionIntegrationIds.includes(connection.integrationId),
  );
  if (!provider.orgConnections) return listed;
  const own = await provider.orgConnections({ orgId, connectionIds: listed.map(connection => connection.id) });
  return listed.filter(connection => own.has(connection.id));
}

/** A 403 when the provider is admin-only and the caller isn't the org's admin. */
async function refuseNonAdmin(
  c: ReturnType<typeof loose>,
  auth: RouteAuth,
  provider: PlatformConnectProviderRegistration,
  orgId: string,
): Promise<Response | undefined> {
  if (!provider.organizationAdminOnly || (await auth.isOrganizationAdmin(c, orgId))) return undefined;
  return c.json(
    {
      error: 'organization_admin_required',
      message: 'Organization administrator access is required to connect this account.',
    },
    403,
  );
}

/**
 * Build the `/web/integrations/platform/*` routes for the registered
 * providers. Callers only mount these when Platform machine credentials are
 * configured.
 */
export function buildPlatformConnectRoutes(options: BuildPlatformConnectRoutesOptions): ApiRoute[] {
  const { auth } = options;
  const providers = new Map(options.providers.map(registration => [registration.provider, registration]));

  return [
    registerApiRoute('/web/integrations/platform/:provider/connections', {
      method: 'GET',
      requiresAuth: false,
      handler: async rawContext => {
        const c = loose(rawContext);
        const provider = providerFromParam(c, providers);
        if (!provider) return c.json({ error: 'unknown_provider' }, 404);
        const resolved = await resolveOrgTenant(c, auth);
        if ('response' in resolved) return resolved.response;
        try {
          const listed = await providerConnections(provider, resolved.tenant.orgId);
          const connections = listed
            .map(connection => ({
              id: connection.id,
              integrationId: connection.integrationId,
              status: connection.status,
              accountLabel: connection.accountLabel,
              ...(connection.connectedAt ? { connectedAt: connection.connectedAt } : {}),
            }));
          // An org-scoped provider reports only the org's own connections, never another org's.
          const listedIds = new Set(listed.map(connection => connection.id));
          const visible = (connectionId: string) => !provider.orgConnections || listedIds.has(connectionId);
          const needsLinking = provider.binding.needsLinking.filter(entry => visible(entry.connectionId));
          const detached = provider.binding.detached.filter(visible);
          return c.json({
            connections,
            ...(needsLinking.length > 0 ? { needsLinking } : {}),
            ...(detached.length > 0 ? { detached } : {}),
          });
        } catch (err) {
          return platformError(c, err);
        }
      },
    }),
    registerApiRoute('/web/integrations/platform/:provider/connect-session', {
      method: 'POST',
      requiresAuth: false,
      handler: async rawContext => {
        const c = loose(rawContext);
        const provider = providerFromParam(c, providers);
        if (!provider) return c.json({ error: 'unknown_provider' }, 404);
        const resolved = await resolveOrgTenant(c, auth);
        if ('response' in resolved) return resolved.response;
        const refused = await refuseNonAdmin(c, auth, provider, resolved.tenant.orgId);
        if (refused) return refused;
        // Clients that collect no settings send no body. Anything else must be valid JSON.
        const raw = await c.req.text();
        let input: unknown = {};
        if (raw.trim()) {
          try {
            input = JSON.parse(raw);
          } catch {
            return c.json({ error: 'invalid_body', message: 'Body must be valid JSON.' }, 400);
          }
        }
        const body = connectSessionBodySchema.safeParse(input);
        if (!body.success) {
          return c.json({ error: 'invalid_body', message: 'params must be an object of string values.' }, 400);
        }
        const params = body.data.params;
        try {
          // Through the project route, so the new connection is born linked
          // to the Factory project and its events are published to it.
          const session = await provider.binding.connect.createConnectSession(provider.integrationId, {
            ...(params ? { connectionConfig: params } : {}),
          });
          provider.binding.invalidateConnections();
          try {
            await provider.onConnectSession?.({ orgId: resolved.tenant.orgId, connectionId: session.connectionId });
          } catch (err) {
            // Never hand out a session the org couldn't record: drop its connection, and a retry starts afresh.
            await provider.binding.connect.disconnect(session.connectionId).catch(disconnectError =>
              logPlatformWarn('Could not drop a connection whose session was refused', {
                connectionId: session.connectionId,
                error: platformErrorMessage(disconnectError),
              }),
            );
            provider.binding.invalidateConnections();
            throw err;
          }
          c.header('Cache-Control', 'no-store');
          return c.json(session, 201);
        } catch (err) {
          return platformError(c, err);
        }
      },
    }),
    registerApiRoute('/web/integrations/platform/:provider/connections/:connectionId/reconnect-session', {
      method: 'POST',
      requiresAuth: false,
      handler: async rawContext => {
        const c = loose(rawContext);
        const provider = providerFromParam(c, providers);
        if (!provider) return c.json({ error: 'unknown_provider' }, 404);
        const resolved = await resolveOrgTenant(c, auth);
        if ('response' in resolved) return resolved.response;
        const refused = await refuseNonAdmin(c, auth, provider, resolved.tenant.orgId);
        if (refused) return refused;
        const connectionId = c.req.param('connectionId');
        if (!connectionId) return c.json({ error: 'connection_required' }, 400);
        try {
          // Confirm the connection is this project's, belongs to this
          // provider and is this org's before minting, so one provider's page
          // cannot reconnect another provider's, another project's or another
          // org's connection.
          const listed = await providerConnections(provider, resolved.tenant.orgId);
          const connection = listed.find(candidate => candidate.id === connectionId);
          if (!connection) return c.json({ error: 'connection_not_found' }, 404);
          const params = await provider.reconnectParams?.(connectionId);
          const session = await provider.binding.connect.createReconnectSession(connectionId);
          provider.binding.invalidateConnections();
          c.header('Cache-Control', 'no-store');
          return c.json({ ...session, ...(params ? { params } : {}) }, 201);
        } catch (err) {
          return platformError(c, err);
        }
      },
    }),
    registerApiRoute('/web/integrations/platform/:provider/link-connections', {
      method: 'POST',
      requiresAuth: false,
      handler: async rawContext => {
        const c = loose(rawContext);
        const provider = providerFromParam(c, providers);
        if (!provider) return c.json({ error: 'unknown_provider' }, 404);
        // Providers that link only through their own flow (Linear's migration) never link org connections.
        if (!provider.binding.linkOrgConnectionsAtBoot) return c.json({ error: 'linking_not_supported' }, 404);
        const resolved = await resolveOrgTenant(c, auth);
        if ('response' in resolved) return resolved.response;
        if (!(await auth.isOrganizationAdmin(c, resolved.tenant.orgId))) {
          return c.json(
            {
              error: 'organization_admin_required',
              message: 'Organization administrator access is required to link connections.',
            },
            403,
          );
        }
        try {
          // An admin's explicit request also links connections someone detached.
          const { linked, needsLinking, detached } = await provider.binding.linkOrgConnections({
            relinkDetached: true,
          });
          return c.json({ linked, needsLinking, detached });
        } catch (err) {
          return platformError(c, err);
        }
      },
    }),
  ];
}
