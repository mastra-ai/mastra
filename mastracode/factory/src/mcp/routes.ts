import { createHash } from 'node:crypto';

import type { Mastra } from '@mastra/core/mastra';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import { createTool } from '@mastra/core/tools';
import type { Tool } from '@mastra/core/tools';
import { MCPServer } from '@mastra/mcp';
import { toFetchResponse, toReqRes } from 'fetch-to-node';
import type { Context } from 'hono';
import { z } from 'zod';

import type { FactoryAccess } from '../access.js';
import { operationOf } from '../api/http.js';
import { createOperationTools } from '../api/mcp.js';
import type { OperationToolsOptions } from '../api/mcp.js';
import { callerRequestContext } from '../auth.js';
import type { FactoryAuthUser } from '../auth.js';
import { PLATFORM_AUTH_PROVIDER } from '../platform-auth-host.js';
import { ensureFactorySourceSession, FactorySourceSessionResolutionError } from '../session/factory-session.js';
import { auditActorProfile } from '../storage/domains/audit/base.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import { FACTORY_TOOL_ANNOTATIONS } from '../tools/annotations.js';
import { createFactoryTools } from '../tools/index.js';
import type { FactoryToolDependencies, FactoryToolScope } from '../tools/index.js';
import { cardFacts } from '../work-items/card-facts.js';
import { matchesSearch, searchTerms } from '../work-items/search-terms.js';
import type { FactoryApiDispatch } from './api-dispatch.js';
import { createFactoryContractTools } from './contract-tools.js';
import type { FactoryContractToolsOptions } from './contract-tools.js';
import { propagateClientDisconnect } from './disconnect.js';
import { factoryActivityEvent } from './events.js';
import type { McpCaller, McpTokenVerifier } from './token.js';

export const FACTORY_MCP_PATH = '/api/mcp';
/** Where the endpoint was served before `/api/mcp`. It redirects there, so connected clients keep working. */
export const LEGACY_FACTORY_MCP_PATH = '/mcp';
const PROTECTED_RESOURCE_PREFIX = '/.well-known/oauth-protected-resource';

/**
 * Tools an MCP client never gets. `factory_message_origin` answers the session
 * that started this one; a connector session is started by a person, not a session.
 */
const EXCLUDED_TOOLS = new Set(['factory_message_origin']);

export interface FactoryMcpConfig {
  /** Serve the MCP endpoint. Default `true`; it is never served without an auth provider. */
  enabled?: boolean;
  /**
   * OAuth authorization servers advertised in the protected-resource metadata
   * (RFC 9728) so clients like ChatGPT know where to sign in. Defaults to the
   * `MASTRA_FACTORY_MCP_AUTHORIZATION_SERVER` env var, then to Mastra Platform's
   * AuthKit when the Factory uses Platform auth. The endpoint isn't served
   * without one, since clients would have nowhere to sign in.
   *
   * Each server must issue JWT access tokens bound to this endpoint with RFC 8707
   * Resource Indicators: `aud` set to `<publicUrl>/api/mcp`. Tokens without that
   * audience are refused. Signing keys come from the `jwks_uri` in the server's
   * `/.well-known/oauth-authorization-server` metadata (RFC 8414), or its
   * `/.well-known/openid-configuration` when that answers 404.
   */
  authorizationServers?: string[];
}

/**
 * MCP requires a server version. The Factory doesn't expose its package
 * version at runtime, so this versions the endpoint's interface instead.
 */
const FACTORY_MCP_SERVER_VERSION = '1.0.0';

/** What a connected client is told the server is for and where to start. */
const FACTORY_MCP_INSTRUCTIONS = [
  'A Mastra Factory tracks software work as work items on a board; agent sessions plan and build them.',
  'Start with `factory_list_attention` for what needs a person, or `search` and `fetch` to find a work item.',
  'Work item tools file, update, move and follow items; session tools start, message and follow the agent sessions working on them.',
  'Every call runs as the signed-in user. When the Factory has a repository, session tools act from a private connector session of theirs.',
].join(' ');

/** Mastra Platform's WorkOS AuthKit, where Platform users sign in. */
export const PLATFORM_MCP_AUTHORIZATION_SERVER = 'https://auth-kit.mastra.ai';

export function resolveMcpAuthorizationServers(
  providerName: string | undefined,
  config: FactoryMcpConfig | undefined,
  env: Record<string, string | undefined> = process.env,
): string[] {
  if (config?.authorizationServers?.length) return config.authorizationServers;
  const fromEnv = env.MASTRA_FACTORY_MCP_AUTHORIZATION_SERVER?.trim();
  if (fromEnv) return [fromEnv];
  if (providerName === PLATFORM_AUTH_PROVIDER) return [PLATFORM_MCP_AUTHORIZATION_SERVER];
  return [];
}

export interface FactoryMcpRoutesDeps {
  /** Resolves a bearer token issued for this endpoint to its caller; `null` when it isn't one. */
  verifyAccessToken: McpTokenVerifier;
  /**
   * Resolves a token the Factory's other routes accept, such as a Platform API
   * key, for clients set up with a static `Authorization` header instead of OAuth.
   */
  authenticateBearer?: (token: string, request: Request) => Promise<McpCaller | null>;
  publicOrigin: string;
  authorizationServers: string[];
  /**
   * The organization the deployment is pinned to, when it is. Other routes
   * refuse anyone outside it; this endpoint refuses tokens for another org.
   */
  organizationId?: string;
  projects: Pick<FactoryProjectsStorage, 'list'>;
  /** Source-control handles a connector session can be filed under, tried in order. */
  sourceControls: readonly SourceControlStorageHandle[];
  tools: FactoryToolDependencies;
  /** Offers the Factory's API routes as tools; left out, callers get only the Factory's own tools. */
  api?: {
    dispatch: FactoryApiDispatch;
    /** Whether the caller administers the org they act in, as the routes decide it. */
    isAdmin: (caller: FactoryAuthUser) => Promise<boolean>;
  };
}

/** The connector session a user's MCP client acts from: one per user and Factory, stable across requests. */
export function connectorSessionId(orgId: string, userId: string, factoryProjectId: string): string {
  const hex = createHash('sha256').update(`mcp\0${orgId}\0${userId}\0${factoryProjectId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Get or create the private user session behind a person's MCP client, so
 * session-scoped tools (start/signal sessions, follow work items) have a real
 * session to act from. A Factory without a connected repository has nowhere to
 * file one; its tools still run against the stable id.
 */
async function ensureConnectorSession(
  deps: FactoryMcpRoutesDeps,
  args: { orgId: string; userId: string; factoryProjectId: string; readOnly: boolean },
): Promise<{ sessionId: string; persisted: boolean }> {
  const sessionId = connectorSessionId(args.orgId, args.userId, args.factoryProjectId);
  if (await deps.tools.sessions.getBySessionId(sessionId)) return { sessionId, persisted: true };
  // Filing the session is a change; a read-only caller's lookups need none.
  if (args.readOnly) return { sessionId, persisted: false };
  for (const sourceControl of deps.sourceControls) {
    try {
      await ensureFactorySourceSession({
        sourceControl,
        orgId: args.orgId,
        factoryProjectId: args.factoryProjectId,
        branch: `factory/mcp-${sessionId.slice(0, 8)}`,
        attributeToUserId: args.userId,
        sessionId,
        visibility: 'private',
      });
      return { sessionId, persisted: true };
    } catch (error) {
      if (!(error instanceof FactorySourceSessionResolutionError)) throw error;
    }
  }
  return { sessionId, persisted: false };
}

function workItemUrl(publicOrigin: string, factoryProjectId: string, workItemId: string): string {
  return `${publicOrigin}/factory/${encodeURIComponent(factoryProjectId)}/work-items/${encodeURIComponent(workItemId)}`;
}

/**
 * `search` and `fetch`, the two tools ChatGPT's connectors and deep research
 * look for, answered from the Factory's work items.
 */
function createSearchFetchTools(
  scope: FactoryToolScope,
  deps: FactoryMcpRoutesDeps,
  inspect: Tool<any, any, any, any> | undefined,
): Record<string, Tool<any, any, any, any>> {
  const project = { orgId: scope.orgId, factoryProjectId: scope.factoryProjectId };
  return {
    search: createTool({
      id: 'search',
      description:
        'Search this Factory’s work items as its board does: by words of the title, a number, a key, an id or a branch, or the link of an issue or pull request. Returns matching items with ids to pass to `fetch`.',
      inputSchema: z.object({
        query: z
          .string()
          .describe('Words to look for, or a pasted link to an issue, a pull request or a Factory card.'),
      }),
      execute: async ({ query }) => {
        const terms = searchTerms(query);
        const items = await deps.tools.workItems.listShared(project);
        const results = items
          // The board's search, with what it computed of each card.
          .filter(item => matchesSearch(cardFacts(item).search, terms))
          .slice(0, 20)
          .map(item => ({
            id: item.id,
            title: item.title,
            url: workItemUrl(deps.publicOrigin, scope.factoryProjectId, item.id),
          }));
        return { results };
      },
    }),
    fetch: createTool({
      id: 'fetch',
      description: 'Fetch everything the Factory knows about one work item, by the id `search` returned.',
      inputSchema: z.object({ id: z.string().describe('Work item id.') }),
      execute: async ({ id }, context) => {
        if (!inspect?.execute) throw new Error('Work item details are unavailable.');
        const details = (await inspect.execute({ workItem: id }, context)) as { item?: { title?: string } };
        return {
          id,
          title: details.item?.title ?? id,
          text: JSON.stringify(details, null, 2),
          url: workItemUrl(deps.publicOrigin, scope.factoryProjectId, id),
          metadata: { factoryProjectId: scope.factoryProjectId },
        };
      },
    }),
  };
}

/** The tools a signed-in person's MCP client sees for one Factory. */
export function createFactoryMcpTools(
  scope: FactoryToolScope,
  deps: FactoryMcpRoutesDeps,
  options: {
    persistedSession?: boolean;
    readOnly?: boolean;
    api?: ApiTools;
  } = {},
): Record<string, Tool<any, any, any, any>> {
  const factoryTools = createFactoryTools({ scope, deps: deps.tools }) as Record<string, Tool<any, any, any, any>>;
  const tools: Record<string, Tool<any, any, any, any>> = {};
  for (const [name, tool] of Object.entries(factoryTools)) {
    if (EXCLUDED_TOOLS.has(name)) continue;
    // Starting a sub-session needs a real parent session row to file it under.
    if (name === 'factory_start_session' && options.persistedSession === false) continue;
    tools[name] = tool;
  }
  Object.assign(tools, createSearchFetchTools(scope, deps, factoryTools.factory_inspect_work_item));
  for (const [name, tool] of Object.entries(tools)) {
    const annotations = FACTORY_TOOL_ANNOTATIONS[name];
    // A read-only caller gets the lookups alone, so writes are neither listed nor callable.
    if (options.readOnly && !annotations?.readOnlyHint) {
      delete tools[name];
      continue;
    }
    if (annotations) tool.mcp = { ...tool.mcp, annotations };
  }
  if (options.api) {
    const { factoryProjectId } = scope;
    const operationTools = createOperationTools({ ...options.api.operations, factoryProjectId });
    const apiTools = {
      ...operationTools,
      ...createFactoryContractTools({ ...options.api.contracts, factoryProjectId }),
    };
    // A hand-written tool keeps its name.
    for (const [name, tool] of Object.entries(apiTools)) tools[name] ??= tool;
  }
  return tools;
}

/** The endpoint's public URL: the audience its access tokens must name. */
export function factoryMcpResource(publicOrigin: string): string {
  return `${publicOrigin}${FACTORY_MCP_PATH}`;
}

/**
 * Every audience the endpoint accepts: its URL, and the `/mcp` URL it had
 * before, whose tokens clients that signed in then still hold.
 */
export function factoryMcpResources(publicOrigin: string): string[] {
  return [factoryMcpResource(publicOrigin), `${publicOrigin}${LEGACY_FACTORY_MCP_PATH}`];
}

/** A permanent redirect that keeps the method, body and query, so MCP clients follow it. */
function redirectTo(path: string) {
  return (c: unknown) => {
    const url = new URL((c as Context).req.url);
    return new Response(null, { status: 308, headers: { Location: `${path}${url.search}` } });
  };
}

function unauthorized(deps: FactoryMcpRoutesDeps, invalidToken: boolean): Response {
  const metadata = `resource_metadata="${deps.publicOrigin}${PROTECTED_RESOURCE_PREFIX}${FACTORY_MCP_PATH}"`;
  return new Response(JSON.stringify({ error: invalidToken ? 'invalid_token' : 'unauthorized' }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json',
      'WWW-Authenticate': invalidToken ? `Bearer error="invalid_token", ${metadata}` : `Bearer ${metadata}`,
    },
  });
}

/** The role that gives a person `access` in the UI, for callers whose sign-in only told us their access. */
const ROLE_FOR_ACCESS: Record<FactoryAccess, string> = { read: 'viewer', write: 'member', admin: 'admin' };

interface ApiTools {
  operations: Omit<OperationToolsOptions, 'factoryProjectId'>;
  contracts: Omit<FactoryContractToolsOptions, 'factoryProjectId'>;
}

/** How the API tools reach the Factory's routes: run in process as the caller the routes would see. */
async function apiToolsFor(
  api: NonNullable<FactoryMcpRoutesDeps['api']>,
  mastra: Mastra,
  tenant: McpCaller & { orgId: string },
  origin: string,
): Promise<ApiTools> {
  const access = tenant.access ?? 'write';
  // Signed in as the other routes sign people in: that user, with their roles or key scopes.
  const caller: FactoryAuthUser = tenant.authUser
    ? { ...tenant.authUser, organizationId: tenant.orgId }
    : {
        id: tenant.userId,
        ...tenant.profile,
        organizationId: tenant.orgId,
        organizationMembershipIds: [tenant.orgId],
        organizationRoles: { [tenant.orgId]: [ROLE_FOR_ACCESS[access]] },
      };
  const admin = await api.isAdmin(caller);
  const operations = (mastra.getServer()?.apiRoutes ?? []).flatMap(route => operationOf(route) ?? []);
  return {
    operations: {
      operations,
      access,
      admin,
      context: () => ({
        tenant: { orgId: tenant.orgId, userId: tenant.userId },
        // MCP callers always sign in.
        authEnabled: true,
        // The caller acts in their org alone.
        isAdmin: async organizationId => admin && organizationId === tenant.orgId,
        audit: (emitter, input) => emitter.emitAs({ user: caller, input }),
        origin: () => ({ actorProfile: auditActorProfile(caller), context: {} }),
        requestContext: callerRequestContext(caller),
      }),
    },
    contracts: {
      access,
      admin,
      origin,
      send: request => api.dispatch(request, { caller, mastra }),
      served: new Set(operations.map(operation => operation.key)),
    },
  };
}

async function handleMcp(deps: FactoryMcpRoutesDeps, c: Context): Promise<Response> {
  const mcpPath = new URL(c.req.url).pathname;

  const token = /^Bearer\s+(.+)$/i.exec(c.req.header('Authorization') ?? '')?.[1]?.trim();
  const tenant = token
    ? ((await deps.verifyAccessToken(token)) ?? (await deps.authenticateBearer?.(token, c.req.raw)) ?? null)
    : null;
  if (!tenant) return unauthorized(deps, Boolean(token));
  if (!tenant.orgId) return c.json({ error: 'organization_required' }, 403);
  if (deps.organizationId && tenant.orgId !== deps.organizationId) {
    return c.json({ error: 'organization_forbidden' }, 403);
  }
  if (tenant.access === null) return c.json({ error: 'forbidden' }, 403);

  // The endpoint URL names no project, so it serves the org's first one:
  // an organization has one Factory project, and extra ones are deprecated.
  const projects = await deps.projects.list({ orgId: tenant.orgId });
  const project = projects.reduce<(typeof projects)[number] | undefined>(
    (first, next) => (!first || next.createdAt < first.createdAt ? next : first),
    undefined,
  );
  if (!project) return c.json({ error: 'not_found' }, 404);
  const factoryProjectId = project.id;

  const { sessionId, persisted } = await ensureConnectorSession(deps, {
    orgId: tenant.orgId,
    userId: tenant.userId,
    factoryProjectId,
    readOnly: tenant.access === 'read',
  });
  const actorProfile = auditActorProfile(tenant.profile);
  const scope: FactoryToolScope = {
    orgId: tenant.orgId,
    factoryProjectId,
    userId: tenant.userId,
    sessionId,
    // A user session's memory lives under its owner.
    resourceId: tenant.userId,
    threadId: sessionId,
    kind: 'user',
    // A signed-in person is driving the client: the same reach as a web UI turn.
    interactive: true,
    ...(actorProfile ? { actorProfile } : {}),
  };
  const mastra = c.get('mastra') as Mastra | undefined;
  const api =
    deps.api && mastra
      ? await apiToolsFor(deps.api, mastra, { ...tenant, orgId: tenant.orgId }, new URL(c.req.url).origin)
      : undefined;

  const server = new MCPServer({
    id: `factory-${factoryProjectId}`,
    name: `${project.name ?? 'Mastra'} Factory`,
    version: FACTORY_MCP_SERVER_VERSION,
    description: 'Manage work items, sessions and decisions in a Mastra Factory.',
    instructions: FACTORY_MCP_INSTRUCTIONS,
    // VS Code and Cursor still open with 2025-era `initialize`; serve them statelessly.
    legacy: 'stateless',
    tools: createFactoryMcpTools(scope, deps, {
      persistedSession: persisted,
      readOnly: tenant.access === 'read',
      ...(api ? { api } : {}),
    }),
    events: {
      'factory.activity': factoryActivityEvent({
        orgId: tenant.orgId,
        factoryProjectId,
        audit: deps.tools.audit,
        workItems: deps.tools.workItems,
        sessions: deps.tools.sessions,
        viewer: { orgId: tenant.orgId, userId: tenant.userId },
      }),
    },
  });

  const { req, res } = toReqRes(c.req.raw);
  const done = server
    .startHTTP({ url: new URL(c.req.url), httpPath: mcpPath, req, res })
    .catch(error => {
      console.warn('[factory] MCP request failed:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null }),
        );
      }
    })
    .finally(() => void server.close());
  const response = propagateClientDisconnect(await toFetchResponse(res), res);
  if (res.writableEnded) await done;
  return response;
}

/**
 * The Factory's MCP endpoint: Streamable HTTP at `/api/mcp`, in place of the
 * framework's built-in server, plus its RFC 9728 protected-resource metadata at
 * the path-suffixed well-known URL. The old `/mcp` URLs redirect here. Callers
 * sign in with OAuth and present a token issued for this URL; they get the
 * tools a web UI session would.
 */
export function buildFactoryMcpRoutes(deps: FactoryMcpRoutesDeps): ApiRoute[] {
  const handler = (c: unknown) => handleMcp(deps, c as Context);
  const metadata = {
    resource: factoryMcpResource(deps.publicOrigin),
    authorization_servers: deps.authorizationServers,
    bearer_methods_supported: ['header'],
    resource_name: 'Mastra Factory',
  };
  return [
    // Under the framework's reserved `/api` prefix: Factory serves this in place of the built-in MCP server.
    ...(['POST', 'GET', 'DELETE'] as const).map(method => ({
      ...registerApiRoute(FACTORY_MCP_PATH, { method, requiresAuth: false, handler }),
      _mastraInternal: true as const,
    })),
    registerApiRoute(`${PROTECTED_RESOURCE_PREFIX}${FACTORY_MCP_PATH}`, {
      method: 'GET',
      requiresAuth: false,
      handler: c => c.json(metadata),
    }),
    ...(['POST', 'GET', 'DELETE'] as const).map(method =>
      registerApiRoute(LEGACY_FACTORY_MCP_PATH, {
        method,
        requiresAuth: false,
        handler: redirectTo(FACTORY_MCP_PATH),
      }),
    ),
    registerApiRoute(`${PROTECTED_RESOURCE_PREFIX}${LEGACY_FACTORY_MCP_PATH}`, {
      method: 'GET',
      requiresAuth: false,
      handler: redirectTo(`${PROTECTED_RESOURCE_PREFIX}${FACTORY_MCP_PATH}`),
    }),
  ];
}
