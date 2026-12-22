import type { Mastra } from '@mastra/core';
import type { ToolsInput } from '@mastra/core/agent';
import type { FGARouteConfig, MastraFGAPermissionInput } from '@mastra/core/auth/ee';
import type { WaitUntilFn } from '@mastra/core/channels';
import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute, MastraMCPToolset, ValidationErrorHook, ValidationErrorResponse } from '@mastra/core/server';
import type * as z from 'zod/v4';
import type { InMemoryTaskStore } from '../../a2a/store';
import type { BuiltinMCPCapabilities } from '../../mcp/capabilities';
import type { OpenAPIRoute } from '../openapi-utils';
import { A2A_ROUTES } from './a2a';
import { AGENT_BUILDER_ROUTES } from './agent-builder';
import { AGENT_CONTROLLER_ROUTES } from './agent-controller';
import { AGENTS_ROUTES } from './agents';
import type { AgentRoutes } from './agents';
import { AUTH_ROUTES } from './auth';
import { BACKGROUND_TASK_ROUTES } from './background-tasks';
import { CHANNELS_ROUTES } from './channels';
import { CONVERSATIONS_ROUTES } from './conversations';
import { DATASETS_ROUTES } from './datasets';
import { DYNAMIC_WORKFLOWS_ROUTES } from './dynamic-workflows';
import { EDITOR_BUILDER_ROUTES } from './editor-builder';
import { KNOWLEDGE_ROUTES } from './knowledge';
import { LEGACY_ROUTES } from './legacy';
import { LOGS_ROUTES } from './logs';
import { MCP_ROUTES } from './mcp';
import { MEMORY_ROUTES } from './memory';
import { OBSERVABILITY_ROUTES } from './observability';
import { PROCESSOR_PROVIDER_ROUTES } from './processor-providers';
import { PROCESSORS_ROUTES } from './processors';
import { RESPONSES_ROUTES } from './responses';
import { SCHEDULES_ROUTES } from './schedules';
import { SCORES_ROUTES } from './scorers';
import { STORED_AGENTS_ROUTES } from './stored-agents';
import type { StoredAgentRoutes } from './stored-agents';
import { STORED_MCP_CLIENTS_ROUTES } from './stored-mcp-clients';
import { STORED_PROMPT_BLOCKS_ROUTES } from './stored-prompt-blocks';
import { STORED_SCORERS_ROUTES } from './stored-scorers';
import { STORED_SKILLS_ROUTES } from './stored-skills';
import { STORED_WORKSPACES_ROUTES } from './stored-workspaces';
import type { MastraStreamReturn } from './stream-types';
import { SYSTEM_ROUTES } from './system';
import { TOOL_PROVIDER_ROUTES } from './tool-providers';
import { TOOLS_ROUTES } from './tools';
import { VAULT_ROUTES } from './vault';
import { VECTORS_ROUTES } from './vectors';
import { WORKFLOWS_ROUTES } from './workflows';
import { WORKSPACE_ROUTES } from './workspace';

/**
 * Server context fields that are available to route handlers.
 * These are injected by the server adapters (Express, Hono, etc.)
 * Fields other than `mastra` are optional to allow direct handler testing.
 */
export type ServerContext = {
  mastra: Mastra;
  requestContext: RequestContext;
  registeredTools?: ToolsInput;
  taskStore?: InMemoryTaskStore;
  abortSignal: AbortSignal;
  /** The route prefix configured for the server (e.g., '/api') */
  routePrefix?: string;
  /** The web-standard Request object for accessing headers, cookies, etc. */
  request?: Request;
  /**
   * The platform's `waitUntil` for this request (Cloudflare and Netlify execution context, Vercel
   * `@vercel/functions`). Keeps background work such as thread title generation alive after the response.
   */
  waitUntil?: WaitUntilFn;
};

/**
 * Utility type to infer parameters from Zod schemas.
 * Merges path params, query params, and body params into a single type.
 */
export type InferParams<
  TPathSchema extends z.ZodTypeAny | undefined,
  TQuerySchema extends z.ZodTypeAny | undefined,
  TBodySchema extends z.ZodTypeAny | undefined,
> = (TPathSchema extends z.ZodTypeAny ? z.infer<TPathSchema> : {}) &
  (TQuerySchema extends z.ZodTypeAny ? z.infer<TQuerySchema> : {}) &
  (TBodySchema extends z.ZodTypeAny ? z.infer<TBodySchema> : {});

/**
 * All supported response types for server routes.
 * - 'json': Standard JSON response
 * - 'stream': Streaming response (SSE or raw stream)
 * - 'datastream-response': Pre-built Response object for data streams
 * - 'mcp-http': MCP Streamable HTTP transport (handled by adapter)
 * - 'mcp-sse': MCP SSE transport (handled by adapter)
 */
export type ResponseType = 'stream' | 'json' | 'datastream-response' | 'mcp-http' | 'mcp-sse';

/**
 * Opt-in metadata that exposes a route as a tool on the built-in Mastra MCP server.
 * The tool runs the route in-process, with the same authorization as the HTTP request.
 */
export interface RouteMCPConfig {
  /** Toolset the tool belongs to. */
  toolset: MastraMCPToolset;
  /** MCP tool name. */
  name: string;
  /** Tool description shown to MCP clients. */
  description: string;
  /**
   * Only offer the tool when the server supports it, for example when the observability store can run
   * trace queries. Evaluated on each MCP request; store capabilities are cached per process after a successful lookup.
   */
  requires?: (capabilities: BuiltinMCPCapabilities) => boolean;
}

export type ServerRouteHandler<
  TParams = Record<string, unknown>,
  TResponse = unknown,
  TResponseType extends ResponseType = 'json',
> = (
  params: TParams & ServerContext,
) => Promise<
  TResponseType extends 'stream'
    ? MastraStreamReturn
    : TResponseType extends 'datastream-response'
      ? Response
      : TResponse
>;

/**
 * Phantom type for preserving Zod schema types on routes.
 * Not present at runtime — used only for type-level inference via RouteMap.
 */
export interface RouteSchemas<
  TPathSchema = unknown,
  TQuerySchema = unknown,
  TBodySchema = unknown,
  TResponseSchema = unknown,
> {
  readonly pathParams: TPathSchema;
  readonly queryParams: TQuerySchema;
  readonly body: TBodySchema;
  readonly response: TResponseSchema;
}

export type ServerRoute<
  TParams = Record<string, unknown>,
  TResponse = unknown,
  TResponseType extends ResponseType = ResponseType,
  TSchemas extends RouteSchemas = RouteSchemas,
  TMethod extends string = string,
  TPath extends string = string,
> = Omit<ApiRoute, 'handler' | 'createHandler' | 'method' | 'path' | 'openapi'> & {
  method: TMethod;
  path: TPath;
  responseType: TResponseType;
  streamFormat?: 'sse' | 'stream'; // Only used when responseType is 'stream', defaults to 'stream'
  sseFlushOnConnect?: boolean;
  // Method signature is bivariant in params, allowing heterogeneous route arrays
  // while still preserving specific param types on individual routes.
  handler(params: TParams & ServerContext): ReturnType<ServerRouteHandler<TParams, TResponse, TResponseType>>;
  pathParamSchema?: z.ZodSchema;
  queryParamSchema?: z.ZodSchema;
  bodySchema?: z.ZodSchema;
  responseSchema?: z.ZodSchema;
  openapi?: OpenAPIRoute; // Auto-generated OpenAPI spec for this route
  maxBodySize?: number; // Optional route-specific body size limit in bytes
  deprecated?: boolean; // Flag for deprecated routes (used for route parity, skipped in tests)
  /**
   * Permission required to access this route (EE feature).
   * If set, the user must have this permission to access the route.
   * Uses the format: `resource:action` or `resource:action:resourceId`
   *
   * When an array is provided, the user needs ANY ONE of the listed permissions
   * (logical OR). This is useful for routes that serve multiple resource types,
   * e.g. a streaming endpoint used by both runtime and stored agents.
   *
   * @example
   * requiresPermission: MastraFGAPermissions.AGENTS_READ
   * requiresPermission: MastraFGAPermissions.WORKFLOWS_EXECUTE
   */
  requiresPermission?: MastraFGAPermissionInput | MastraFGAPermissionInput[];
  /**
   * FGA authorization config for this route (EE feature).
   * If set, the user must have the specified permission on the resource.
   *
   * @example
   * fga: { resourceType: 'agent', resourceIdParam: 'agentId', permission: MastraFGAPermissions.AGENTS_EXECUTE }
   */
  fga?: FGARouteConfig;
  onValidationError?: ValidationErrorHook;
  /** Builds the response when the request body cannot be parsed (e.g. malformed JSON). */
  onBodyParseError?: (error: { message: string }) => ValidationErrorResponse;
  /** Exposes this route as a tool on the built-in Mastra MCP server. */
  mcp?: RouteMCPConfig;
  /**
   * `'bearer'` accepts credentials only from the `Authorization` header and always uses `server.auth`:
   * Studio client-type routing, cookies, and the `apiKey` query parameter are ignored.
   */
  authTransport?: 'bearer';
  /** @internal Phantom type — not present at runtime. Used for type-level schema inference. */
  readonly __schemas?: TSchemas;
};

/**
 * Routes the package can serve that are **not** mounted by default. An app opts in
 * by spreading them into `server.apiRoutes`:
 *
 * ```ts
 * import { KNOWLEDGE_ROUTES } from '@mastra/server/server-adapter';
 *
 * new Mastra({
 *   server: { apiRoutes: [...KNOWLEDGE_ROUTES] },
 * });
 * ```
 *
 * Knowledge browsing is opt-in because it reads every page as the instance owner,
 * so a host should decide deliberately who may call it (auth, RBAC `knowledge:read`, FGA).
 */
export const OPT_IN_ROUTES: readonly ServerRoute[] = [...KNOWLEDGE_ROUTES];

const OPT_IN_ROUTE_SET = new Set<ServerRoute>(OPT_IN_ROUTES);

/**
 * Every route the package can serve: the routes every server mounts, plus the opt-in
 * ones. Code generators derive from this, so a route an app registers deliberately
 * still has types, permissions and CLI metadata.
 */
export const ALL_SERVER_ROUTES: readonly ServerRoute[] = [
  ...AGENTS_ROUTES,
  ...AUTH_ROUTES,
  ...WORKFLOWS_ROUTES,
  ...TOOLS_ROUTES,
  ...PROCESSORS_ROUTES,
  ...RESPONSES_ROUTES,
  ...CONVERSATIONS_ROUTES,
  ...MEMORY_ROUTES,
  ...SCORES_ROUTES,
  ...OBSERVABILITY_ROUTES,
  ...LOGS_ROUTES,
  ...VECTORS_ROUTES,
  ...KNOWLEDGE_ROUTES,
  ...A2A_ROUTES,
  ...WORKSPACE_ROUTES,
  ...LEGACY_ROUTES,
  ...MCP_ROUTES,
  ...STORED_AGENTS_ROUTES,
  ...DYNAMIC_WORKFLOWS_ROUTES,
  ...STORED_MCP_CLIENTS_ROUTES,
  ...STORED_PROMPT_BLOCKS_ROUTES,
  ...STORED_SCORERS_ROUTES,
  ...STORED_WORKSPACES_ROUTES,
  ...STORED_SKILLS_ROUTES,
  ...TOOL_PROVIDER_ROUTES,
  ...PROCESSOR_PROVIDER_ROUTES,
  ...SYSTEM_ROUTES,
  ...DATASETS_ROUTES,
  ...BACKGROUND_TASK_ROUTES,
  ...EDITOR_BUILDER_ROUTES,
  ...AGENT_BUILDER_ROUTES,
  ...SCHEDULES_ROUTES,
  ...CHANNELS_ROUTES,
  ...AGENT_CONTROLLER_ROUTES,
  ...VAULT_ROUTES,
];

/**
 * Routes every Mastra server mounts: everything in {@link ALL_SERVER_ROUTES} except the
 * {@link OPT_IN_ROUTES} an app has to register itself.
 */
export const SERVER_ROUTES: readonly ServerRoute[] = ALL_SERVER_ROUTES.filter(route => !OPT_IN_ROUTE_SET.has(route));

const VAULT_ROUTE_SET = new Set<ServerRoute>(VAULT_ROUTES);

/**
 * The {@link SERVER_ROUTES} this Mastra instance mounts. Vault routes are left out unless a Vault is configured.
 */
export function getServerRoutes(mastra: Mastra): readonly ServerRoute[] {
  // Older @mastra/core versions have no getVault().
  if ((mastra as Partial<Pick<Mastra, 'getVault'>>).getVault?.()) return SERVER_ROUTES;
  return SERVER_ROUTES.filter(route => !VAULT_ROUTE_SET.has(route));
}

/**
 * Union type of all individual route arrays.
 * Built from the per-domain `as const` tuples to preserve each route's specific schema types.
 */
export type ServerRoutes = readonly [
  ...AgentRoutes,
  ...typeof AUTH_ROUTES,
  ...typeof WORKFLOWS_ROUTES,
  ...typeof TOOLS_ROUTES,
  ...typeof PROCESSORS_ROUTES,
  ...typeof RESPONSES_ROUTES,
  ...typeof CONVERSATIONS_ROUTES,
  ...typeof MEMORY_ROUTES,
  ...typeof SCORES_ROUTES,
  ...typeof OBSERVABILITY_ROUTES,
  ...typeof LOGS_ROUTES,
  ...typeof VECTORS_ROUTES,
  ...typeof KNOWLEDGE_ROUTES,
  ...typeof A2A_ROUTES,
  ...typeof AGENT_BUILDER_ROUTES,
  ...typeof WORKSPACE_ROUTES,
  ...typeof LEGACY_ROUTES,
  ...typeof MCP_ROUTES,
  ...StoredAgentRoutes,
  ...typeof STORED_MCP_CLIENTS_ROUTES,
  ...typeof STORED_PROMPT_BLOCKS_ROUTES,
  ...typeof STORED_SCORERS_ROUTES,
  ...typeof STORED_WORKSPACES_ROUTES,
  ...typeof STORED_SKILLS_ROUTES,
  ...typeof TOOL_PROVIDER_ROUTES,
  ...typeof PROCESSOR_PROVIDER_ROUTES,
  ...typeof SYSTEM_ROUTES,
  ...typeof DATASETS_ROUTES,
  ...typeof EDITOR_BUILDER_ROUTES,
  ...typeof CHANNELS_ROUTES,
  ...typeof VAULT_ROUTES,
];

// Export route builder and OpenAPI utilities
export { createRoute, createPublicRoute, pickParams, jsonQueryParam, wrapSchemaForQueryParams } from './route-builder';
export { generateOpenAPIDocument } from '../openapi-utils';

// Opt-in route sets, for apps that register them through `server.apiRoutes`.
export { KNOWLEDGE_ROUTES } from './knowledge';

// Export permission utilities
export { derivePermission, extractResource, deriveAction, getEffectivePermission } from './permissions';
