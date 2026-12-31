import type { IncomingMessage } from 'node:http';
import type { MastraAuthConfig as InternalMastraAuthConfig } from '@internal/auth/types';
import type { Handler, MiddlewareHandler, Context } from 'hono';
import type { cors } from 'hono/cors';
import type { ZodError } from 'zod/v4';
import type { FGARouteConfig, IFGAProvider } from '../auth/ee/interfaces/fga';
import type { MastraFGAPermissionInput } from '../auth/ee/interfaces/permissions.generated';
import type { IRBACProvider } from '../auth/ee/interfaces/rbac';
import type { Mastra } from '../mastra';
import type { RequestContext } from '../request-context';
import type { IMastraAuthProvider } from './auth';
import type { DescribeRouteOptions } from './openapi-types';

export type { MiddlewareHandler, Handler, Context } from 'hono';
export type { DescribeRouteOptions } from './openapi-types';

type RouteFGAConfig = FGARouteConfig;

export type Methods = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'ALL';

export type ApiRouteHandler = (c: any) => Response | Promise<Response>;

type ApiRouteBase = {
  path: string;
  method: Methods;
  requiresAuth?: boolean;
  requiresPermission?: MastraFGAPermissionInput | MastraFGAPermissionInput[];
  fga?: RouteFGAConfig;
  /** Framework-generated route. Bypasses the apiPrefix collision check. Mastra-internal — do not use. */
  _mastraInternal?: true;
};

type HonoApiRoute = ApiRouteBase & {
  middleware?: MiddlewareHandler | MiddlewareHandler[];
  openapi?: DescribeRouteOptions;
  cors?: CorsOptions;
} & ({ handler: Handler } | { createHandler: ({ mastra }: { mastra: Mastra }) => Promise<ApiRouteHandler> });

/**
 * Structural mirror of the generated OpenAPI metadata attached to a
 * `ServerRoute` by `createRoute()` in `@mastra/server/server-adapter`.
 * Core cannot import from `@mastra/server`, so keep this in sync with
 * `generateRouteOpenAPI()` in `packages/server/src/server/server-adapter/routes/route-builder.ts`.
 */
type SchemaApiRouteOpenAPI = {
  hide?: boolean;
  summary?: string;
  description?: string;
  tags?: string[];
  deprecated?: boolean;
  requestParams?: {
    path?: unknown;
    query?: unknown;
  };
  requestBody?: {
    content: {
      'application/json': {
        schema: unknown;
      };
    };
  };
  responses: Record<
    string,
    {
      description: string;
      content?: {
        'application/json': {
          schema: unknown;
        };
      };
    }
  >;
};

/**
 * A schema-aware route created by `createRoute()` from a server adapter.
 * The adapter registers these through its native route pipeline so parsing,
 * validation, response handling, and generated OpenAPI metadata are preserved.
 *
 * Structural mirror of `ServerRoute` in
 * `packages/server/src/server/server-adapter/routes/index.ts` (core cannot
 * import from `@mastra/server`). Keep the two in sync. Unlike Hono-style
 * routes, schema routes do not support `middleware` or `cors`.
 */
type SchemaApiRoute = ApiRouteBase & {
  /** Runtime discriminator attached by `createRoute()`. */
  readonly _mastraSchemaRoute: true;
  responseType: 'stream' | 'json' | 'datastream-response' | 'mcp-http' | 'mcp-sse';
  handler(params: any): Promise<unknown>;
  streamFormat?: 'sse' | 'stream';
  sseFlushOnConnect?: boolean;
  pathParamSchema?: unknown;
  queryParamSchema?: unknown;
  bodySchema?: unknown;
  responseSchema?: unknown;
  openapi?: SchemaApiRouteOpenAPI;
  maxBodySize?: number;
  deprecated?: boolean;
  onValidationError?: ValidationErrorHook;
};

export type ApiRoute = HonoApiRoute | SchemaApiRoute;

export type Middleware =
  | MiddlewareHandler
  | {
      path: string;
      handler: MiddlewareHandler;
      /**
       * Also run this middleware on matching routes declared public with
       * `requiresAuth: false`, both custom and built-in. The built-in ones
       * include the Studio sign-in routes, so a handler that rejects
       * unauthenticated requests there blocks sign-in.
       * @default false
       */
      runOnPublicRoutes?: boolean;
    };

export type CorsOptions = Parameters<typeof cors>[0];

export type ContextWithMastra = Context<{
  Variables: {
    mastra: Mastra;
    requestContext: RequestContext;
    customRouteAuthConfig?: Map<string, boolean>;
  };
}>;

export type MastraAuthConfig<TUser = unknown> = InternalMastraAuthConfig<TUser, ContextWithMastra>;

export type HttpLoggingConfig = {
  /**
   * Enable HTTP request logging
   */
  enabled: boolean;
  /**
   * Log level for HTTP requests
   * @default 'info'
   */
  level?: 'debug' | 'info' | 'warn';
  /**
   * Paths to exclude from logging (e.g., health checks)
   * @example ['/health', '/ready', '/metrics']
   */
  excludePaths?: string[];
  /**
   * Include request headers in logs
   * @default false
   */
  includeHeaders?: boolean;
  /**
   * Include query parameters in logs
   * @default false
   */
  includeQueryParams?: boolean;
  /**
   * Headers to redact from logs (if includeHeaders is true)
   * @default ['authorization', 'cookie']
   */
  redactHeaders?: string[];
};

export type ValidationErrorContext = 'query' | 'body' | 'path';

export type ValidationErrorResponse = {
  status: number;
  body: unknown;
};

export type A2AAgentCardSigningConfig = {
  /**
   * Private signing key used to sign the Agent Card.
   * Supports PKCS#8 PEM strings or JsonWebKey.
   */
  privateKey: string | JsonWebKey;
  /**
   * Protected JWS header values. `alg` is required.
   * Optional fields like `kid` and `jku` can be supplied here.
   */
  protectedHeader: {
    alg: string;
    [key: string]: unknown;
  };
  /**
   * Optional unprotected JWS header values.
   */
  header?: Record<string, unknown>;
};

export type A2AConfig = {
  /**
   * Optional Agent Card signing configuration.
   * When provided, Mastra signs the served Agent Card and includes `signatures`.
   */
  agentCardSigning?: A2AAgentCardSigningConfig;
};

export type ValidationErrorHook = (
  error: ZodError,
  context: ValidationErrorContext,
  /** The raw value that failed validation (e.g. the request body), when available. */
  input?: unknown,
) => ValidationErrorResponse | undefined | void;

export type StoredResourceScopeConfig =
  | boolean
  | {
      /**
       * Metadata key used to persist the resolved stored-resource scope.
       *
       * @default 'mastra.resourceId'
       */
      metadataKey?: string;
      /**
       * Resolve the stored-resource scope for the current request. When omitted,
       * Mastra uses MASTRA_RESOURCE_ID_KEY from the request context.
       */
      resolve?: (context: {
        requestContext?: RequestContext;
        user?: unknown;
      }) => string | undefined | null | Promise<string | undefined | null>;
      /**
       * When true, scoped stored-resource routes fail if no scope can be resolved.
       *
       * @default true
       */
      requireScope?: boolean;
    };

export type StoredResourcesConfig = {
  /**
   * Opt-in tenant/resource scoping for stored resources. When enabled, stored
   * resource handlers persist and filter a scope value in record metadata.
   */
  scope?: StoredResourceScopeConfig;
};

/**
 * Groups of tools served by the built-in MCP server. `memory`, `observability`, `observability_analytics`
 * and `stored_agents` are only served when the server has memory, an observability store, or the editor.
 */
export type MastraMCPToolset =
  | 'agents'
  | 'workflows'
  | 'tools'
  | 'memory'
  | 'observability'
  | 'observability_analytics'
  | 'stored_agents';

/** Primitive ids (as registered on Mastra) selected per primitive type. */
export type ServerMCPPrimitiveFilter = {
  agents?: string[];
  workflows?: string[];
  tools?: string[];
};

export type ServerMCPConfig = {
  /**
   * `'dev'` serves the endpoint under `mastra dev`, and in production only when `server.auth` is configured.
   * `true` always serves it (logs a warning when no auth is configured). `false` never serves it.
   * @default 'dev'
   */
  enabled?: boolean | 'dev';
  /**
   * Path of the endpoint, mounted under the API prefix.
   * @default '/mcp'
   */
  path?: string;
  /**
   * Toolsets to serve. Clients can narrow this per request with `?toolsets=` or `X-MCP-Toolsets`.
   * @default ['agents', 'workflows', 'tools', 'memory', 'observability', 'observability_analytics', 'stored_agents']
   */
  toolsets?: MastraMCPToolset[];
  /**
   * Up to this many visible agents/workflows are listed as an enum on the operation tools' id argument,
   * and up to this many registered tools are exposed as individual `tool_<id>` tools.
   * @default 25
   */
  enumLimit?: number;
  /** Agents and workflows that also get a dedicated `agent_<id>` / `workflow_<id>` tool. */
  featured?: { agents?: string[]; workflows?: string[] };
  /**
   * Only serve tools whose backing route is a read operation.
   * @default false
   */
  readOnly?: boolean;
  /**
   * @deprecated Has no effect: the built-in MCP server no longer serves MCP Apps.
   */
  apps?: boolean;
  /**
   * Serve the official Mastra Agent Skills (`skill://mastra/SKILL.md`, `skill://mastra-factory/SKILL.md`) to
   * clients that support the MCP Skills extension. Needs a version of `@mastra/mcp` that serves skills.
   * @default true
   */
  skills?: boolean;
  /**
   * @deprecated Has no effect: the built-in MCP server no longer serves MCP Apps, which used it for "Open in Studio" links.
   */
  studioUrl?: string | false;
  /** When set for a primitive type, only these ids are exposed. */
  include?: ServerMCPPrimitiveFilter;
  /** Ids that are never exposed. Takes precedence over `include`. */
  exclude?: ServerMCPPrimitiveFilter;
  /** Server identity reported to MCP clients. */
  serverInfo?: { name?: string; version?: string; title?: string; instructions?: string };
  /**
   * OAuth 2.0 Protected Resource Metadata (RFC 9728) for MCP clients. Served at
   * `/.well-known/oauth-protected-resource` when `server.auth` is configured.
   */
  oauth?: ServerMCPOAuthConfig;
  /**
   * MCP Server Card (SEP-2127) served without auth at `<path>/server-card` while the endpoint is served: public
   * metadata (name, version, description, endpoint URL, protocol versions) that lets clients and registries discover
   * the server before connecting. Fields default to `serverInfo` and the endpoint; set them here to override.
   * `false` stops serving it.
   * @experimental The Server Card extension is experimental; its shape may change.
   */
  card?: ServerMCPCardConfig | false;
};

/** Overrides for the built-in MCP endpoint's Server Card. */
export type ServerMCPCardConfig = {
  /**
   * Reverse-DNS name with exactly one slash. Defaults to the endpoint host in reverse-DNS order and `mastra`, such as
   * `com.example.api/mastra` for `https://api.example.com/api/mcp`.
   * @example 'com.example/assistant'
   */
  name?: string;
  /** Display name, 1-100 characters. Defaults to `serverInfo.title`, then `serverInfo.name`. */
  title?: string;
  /** 1-100 characters. */
  description?: string;
  /** Homepage or documentation URL. */
  websiteUrl?: string;
  /** Where the server's source code lives. */
  repository?: { url: string; source: string; subfolder?: string; id?: string };
  /** Icons clients can show for the server. */
  icons?: { src: string; mimeType?: string; sizes?: string[]; theme?: 'light' | 'dark' }[];
  /**
   * Public URL of the MCP endpoint, as an absolute http(s) URL (not a template). Defaults to `oauth.resource`, then
   * to the URL the card was requested under.
   * Set it behind a proxy so the card names the public URL and shared caches can store it.
   * @example 'https://api.example.com/api/mcp'
   */
  url?: string;
};

export type ServerMCPOAuthConfig = {
  /** Authorization servers that issue tokens for this endpoint. Defaults to the auth provider's `getOAuthMetadata()`. */
  authorizationServers?: string[];
  /** OAuth scopes advertised to clients. Defaults to the auth provider's `getOAuthMetadata()`. */
  scopesSupported?: string[];
} & (
  | {
      /**
       * Canonical URL of the MCP endpoint, e.g. `https://api.example.com/api/mcp`. Defaults to the endpoint URL
       * derived from the incoming request; set it when the server runs behind a proxy.
       *
       * When set, tokens whose audience (`aud`) does not include this value are rejected on the MCP endpoint,
       * for auth providers that implement `verifyAudience`.
       */
      resource: string;
      /**
       * Reject MCP requests authenticated by a provider that can't check the token audience (it has no
       * `verifyAudience`, including such providers inside `CompositeAuth`). By default those requests are
       * accepted and a warning is logged. Requires `resource`.
       * @default false
       */
      requireAudience?: boolean;
    }
  | { resource?: undefined; requireAudience?: false }
);

export type ServerConfig = {
  /**
   * Port for the server
   * @default 4111
   */
  port?: number;
  /**
   * Host for the server
   * @default 'localhost'
   */
  host?: string;
  /**
   * Host for Studio API URL. Use this when the server bind address
   * differs from the public domain (e.g., binding to '0.0.0.0' but accessible at 'my-app.run.app').
   * When not set, falls back to `host`.
   */
  studioHost?: string;
  /**
   * Protocol for Studio API URL ('http' or 'https').
   * Use this when the public protocol differs from the server's local protocol
   * (e.g., behind a TLS-terminating reverse proxy).
   * When not set, falls back to auto-detected protocol based on HTTPS config.
   */
  studioProtocol?: 'http' | 'https';
  /**
   * Port for Studio API URL. Use this when the external port differs
   * from the server's local port (e.g., server listens on 8080 but is exposed on 443).
   * When not set, falls back to `port`.
   */
  studioPort?: number;
  /**
   * Base path for Mastra Studio UI
   * @default '/'
   * @example '/my-mastra-studio'
   */
  studioBase?: string;
  /**
   * Prefix for API routes
   * @default '/api'
   * @example '/mastra'
   */
  apiPrefix?: string;
  /**
   * Timeout for the server
   */
  timeout?: number;
  /**
   * Max time (ms) to drain in-flight requests after SIGINT/SIGTERM. Must be a
   * finite number from 0 through 2_147_483_647. When the window passes,
   * remaining HTTP connections are force-closed. Mastra shutdown then runs
   * either way before the process exits, giving in-flight evented workflow
   * runs the same window to finish before pubsub is torn down. Set 0 to skip
   * both drains.
   * @default 5000
   */
  drainTimeout?: number;
  /**
   * How Mastra shutdown drains evented workflow runs after SIGINT/SIGTERM.
   * `'step'` stops taking workflow events once the HTTP drain is over,
   * finishes the steps this process is executing, and leaves the next steps
   * to another process on the same pubsub. It applies on a pubsub that
   * redelivers unacknowledged events, such as Redis Streams. `'run'` keeps
   * taking workflow events, and so starting further steps, until
   * `drainTimeout` ends. Other pubsubs always behave like `'run'`.
   * @default 'step'
   */
  drain?: 'run' | 'step';
  /**
   * Whether the generated server and `mastra worker` processes install their
   * own SIGINT/SIGTERM handlers (drain in-flight requests on the server +
   * `mastra.shutdown()` + `process.exit`). Set false to manage signals
   * yourself: register a handler in your Mastra config module, which both
   * load, that calls `mastra.shutdown()` and exits. Note: user code
   * has no access to the HTTP server handle in the generated entry, so HTTP
   * drain is unavailable with false — prefer `drainTimeout`, or a server
   * adapter for full custom lifecycle. With false and no user handler,
   * nothing drains: the signal ends the process immediately, or is ignored
   * when the process is a container's main process (PID 1).
   * @default true
   */
  handleShutdownSignals?: boolean;
  /**
   * Custom API routes for the server
   */
  apiRoutes?: ApiRoute[];
  /**
   * Middleware for the server. Handlers use Hono's `(c, next)` signature and
   * run on Hono-based serving paths: `mastra dev` / `mastra build`,
   * `@mastra/hono`, and adapters built on it such as `@mastra/next` and
   * `@mastra/tanstack-start`. Handlers are skipped for routes declared public
   * with `requiresAuth: false` (see `skipIfFrameworkPublic` in `@mastra/hono`),
   * so they cannot block endpoints such as the Studio sign-in routes. Set
   * `runOnPublicRoutes: true` on a middleware entry to run it there too.
   * Non-Hono adapters (Express, Fastify, Koa) cannot run Hono handlers and log
   * a warning when this is set. Register middleware through the framework's
   * own API there instead.
   */
  middleware?: Middleware | Middleware[];
  /**
   * CORS configuration for the server.
   *
   * Without auth the default origin is `'*'`. With `auth` set, the request origin is
   * reflected instead. `credentials` defaults to `false` unless `auth` is set and
   * `origin` lists the allowed origins explicitly. An `origin` callback also counts
   * as explicit, so a callback that returns every request origin lets any site make
   * cookie-authenticated requests. Restrict the callback or set `credentials: false`.
   * @default { origin: '*', allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowHeaders: ['Content-Type', 'Authorization', 'A2A-Version', 'x-mastra-client-type', 'x-mastra-dev-playground'], exposeHeaders: ['Content-Length', 'X-Requested-With'], credentials: false }
   */
  cors?: CorsOptions | false;
  /**
   * Build configuration for the server
   */
  build?: {
    /**
     * Enable Swagger UI
     * @default false
     */
    swaggerUI?: boolean;
    /**
     * Enable API request logging
     * - Set to `true` for default logging (info level, redacts auth headers)
     * - Set to an object for custom configuration
     * @default false
     * @example
     * // Simple enable
     * apiReqLogs: true
     *
     * // Advanced configuration
     * apiReqLogs: {
     *   enabled: true,
     *   level: 'debug',
     *   excludePaths: ['/health', '/ready'],
     *   includeQueryParams: true,
     * }
     */
    apiReqLogs?: boolean | HttpLoggingConfig;
    /**
     * Enable OpenAPI documentation
     * @default false
     */
    openAPIDocs?: boolean;
  };
  /**
   * Body size limit for the server
   * @default 4_718_592 bytes (4.5 MB)
   */
  bodySizeLimit?: number;

  /**
   * MCP transport options applied to all MCP HTTP and SSE routes.
   * Use this to enable stateless mode for serverless environments
   * (Cloudflare Workers, Vercel Edge, AWS Lambda, etc.).
   */
  mcpOptions?: {
    /**
     * Run MCP in stateless mode without session management
     * @default false
     */
    serverless?: boolean;
    /**
     * Custom session ID generator function
     */
    sessionIdGenerator?: () => string;
    /**
     * Sets `req.auth` on the request handed to the MCP transport, which is what
     * surfaces as `extra.authInfo` inside tool and agent execution.
     *
     * When omitted, the principal resolved by `server.auth` is bridged
     * automatically. Provide this hook when your own middleware performs the
     * verification and you want full control over the resulting `AuthInfo`.
     */
    setRequestAuth?: (req: IncomingMessage, requestContext: RequestContext) => void | Promise<void>;
  };

  /**
   * Built-in Mastra MCP server, served at `{apiPrefix}{path}` (default `/api/mcp`).
   * It exposes your agents, workflows, and tools as MCP tools. Every call runs through the same
   * authentication, permission, and ownership checks as the equivalent HTTP route.
   */
  mcp?: ServerMCPConfig;

  /**
   * A2A-specific server configuration.
   */
  a2a?: A2AConfig;

  /**
   * Authentication configuration for the server.
   *
   * Handles WHO the user is (authentication only).
   * For authorization (WHAT the user can do), use the `rbac` option.
   */
  auth?: MastraAuthConfig<any> | IMastraAuthProvider<any>;

  /**
   * Role-based access control (RBAC) provider for EE (Enterprise Edition).
   *
   * Handles WHAT the user can do (authorization).
   * Use this to enable permission-based access control in Studio.
   *
   * RBAC is separate from authentication:
   * - `auth` handles WHO the user is (authentication)
   * - `rbac` handles WHAT the user can do (authorization)
   *
   * You can mix providers - e.g., use Better Auth for authentication
   * and StaticRBACProvider for authorization.
   *
   * @example Using StaticRBACProvider with role definitions
   * ```typescript
   * import { StaticRBACProvider, DEFAULT_ROLES } from '@mastra/core/auth/ee';
   *
   * const mastra = new Mastra({
   *   server: {
   *     auth: myAuthProvider,
   *     rbac: new StaticRBACProvider({
   *       roles: DEFAULT_ROLES,
   *       getUserRoles: (user) => [user.role],
   *     }),
   *   },
   * });
   * ```
   *
   * @example Using MastraRBACClerk with role mapping
   * ```typescript
   * import { MastraAuthClerk, MastraRBACClerk } from '@mastra/auth-clerk';
   *
   * const mastra = new Mastra({
   *   server: {
   *     auth: new MastraAuthClerk({ clerk }),
   *     rbac: new MastraRBACClerk({
   *       clerk,
   *       roleMapping: {
   *         "org:admin": ["*"],
   *         "org:member": ["agents:read", "workflows:read"],
   *       },
   *     }),
   *   },
   * });
   * ```
   */
  rbac?: IRBACProvider<any>;

  /**
   * FGA provider for fine-grained authorization (EE feature).
   *
   * While `rbac` handles role-based access (WHAT the user can do),
   * `fga` handles relationship-based access (can this user do this action
   * on THIS specific resource).
   */
  fga?: IFGAProvider<any>;

  /**
   * Stored-resource route and handler behavior.
   */
  storedResources?: StoredResourcesConfig;

  /**
   * If you want to run `mastra dev` with HTTPS, you can run it with the `--https` flag and provide the key and cert files here.
   */
  https?: {
    key: Buffer;
    cert: Buffer;
  };

  /**
   * Custom error handler for the server. This hook is called when an unhandled error occurs.
   * Use this to customize error responses, log errors to external services (e.g., Sentry),
   * or implement custom error formatting.
   *
   * @param err - The error that was thrown
   * @param c - The Hono context object, providing access to request details and response methods
   * @returns A Response object or a Promise that resolves to a Response
   *
   * @example
   * ```ts
   * const mastra = new Mastra({
   *   server: {
   *     onError: (err, c) => {
   *       // Log to Sentry
   *       Sentry.captureException(err);
   *
   *       // Return custom formatted response
   *       return c.json({
   *         error: err.message,
   *         timestamp: new Date().toISOString(),
   *       }, 500);
   *     },
   *   },
   * });
   * ```
   */
  onError?: (err: Error, c: Context) => Response | Promise<Response>;

  /**
   * Custom validation error handler for the server. Called when a request fails
   * Zod schema validation (query parameters, request body, or path parameters).
   *
   * Return a `{ status, body }` object to override the default 400 response,
   * or return `undefined` to fall back to the default behavior.
   *
   * @param error - The ZodError from schema validation
   * @param context - Which part of the request failed: 'query', 'body', or 'path'
   *
   * @example
   * ```ts
   * const mastra = new Mastra({
   *   server: {
   *     onValidationError: (error, context) => ({
   *       status: 422,
   *       body: {
   *         ok: false,
   *         errors: error.issues.map(i => ({
   *           path: i.path.join('.'),
   *           message: i.message,
   *         })),
   *         source: context,
   *       },
   *     }),
   *   },
   * });
   * ```
   */
  onValidationError?: ValidationErrorHook;
};

/** A custom API route or a route factory's explicit list of routes. */
export type ApiRouteInput = ApiRoute | ApiRoute[];

/** Server configuration accepted during Mastra construction and updates. */
export type ServerConfigInput = Omit<ServerConfig, 'apiRoutes'> & {
  apiRoutes?: ApiRouteInput[];
};

/**
 * Configuration for Mastra Studio authentication and authorization.
 *
 * Studio authentication is independent from server (API) authentication,
 * allowing you to use different providers for internal team members (Studio)
 * vs external customers (API).
 *
 * @example Using separate providers for Studio and API
 * ```typescript
 * const mastra = new Mastra({
 *   server: {
 *     // API authentication for external customers
 *     auth: new MastraAuthWorkos({ ... }),
 *     rbac: new MastraRBACWorkos({ ... }),
 *   },
 *   studio: {
 *     // Studio authentication for internal team
 *     auth: new MastraAuthOkta({ ... }),
 *     rbac: new StaticRBACProvider({
 *       roles: DEFAULT_ROLES,
 *       getUserRoles: (user) => [user.role],
 *     }),
 *   },
 * });
 * ```
 */
export type StudioConfig = {
  /**
   * Authentication provider for Studio UI.
   *
   * Handles WHO can access Studio (authentication only).
   * For authorization (WHAT users can do in Studio), use the `rbac` option.
   *
   * When not configured, Studio operates without authentication (development mode).
   */
  auth?: MastraAuthConfig<any> | IMastraAuthProvider<any>;

  /**
   * Role-based access control (RBAC) provider for Studio.
   *
   * Handles WHAT authenticated Studio users can do.
   * Controls access to Studio features like team management, user listing, etc.
   *
   * @example
   * ```typescript
   * rbac: new StaticRBACProvider({
   *   roles: DEFAULT_ROLES,
   *   getUserRoles: (user) => [user.role],
   * }),
   * ```
   */
  rbac?: IRBACProvider<any>;

  /**
   * FGA provider for fine-grained authorization in Studio.
   *
   * Enables relationship-based access control for Studio resources.
   */
  fga?: IFGAProvider<any>;
};
