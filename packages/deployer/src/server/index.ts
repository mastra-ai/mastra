import { readFile, stat } from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import * as https from 'node:https';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { swaggerUI } from '@hono/swagger-ui';
import type { Agent } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core/mastra';
import type { ApiRoute, CorsOptions } from '@mastra/core/server';
import { Tool } from '@mastra/core/tools';
import { MastraServer, setupBrowserStream, skipIfFrameworkPublic } from '@mastra/hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { InMemoryTaskStore } from '@mastra/server/a2a/store';
import { findMatchingCustomRoute } from '@mastra/server/auth';
import {
  BUILTIN_MCP_SERVER_CARD_ROUTE,
  SERVER_ROUTES,
  isBuiltinMCPServerCardServed,
  resolveServerRoute,
} from '@mastra/server/server-adapter';
import type { ServerRoute } from '@mastra/server/server-adapter';
import type { MiddlewareHandler as HonoMiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { timeout } from 'hono/timeout';
import { escapeStudioHtmlValue, injectStudioHtmlConfig, normalizeStudioBase } from '../build/utils';
import { describeRoute } from './describe-route';
import { agentLearningProxyHandler } from './handlers/agent-learning';
import {
  closeRefreshStreams,
  getTriggerClientsRefreshPayload,
  handleClientsRefreshRequest,
  isHotReloadDisabled,
} from './handlers/client';
import { errorHandler } from './handlers/error';
import { healthHandler } from './handlers/health';
import { restartAllActiveWorkflowRunsHandler } from './handlers/restart-active-runs';
import { rootHandler } from './handlers/root';
import type { ServerBundleOptions } from './types';
import { welcomeHtml } from './welcome';

// Get studio path from env or default to ./studio relative to cwd
const getStudioPath = () => {
  if (process.env.MASTRA_STUDIO_PATH) {
    return process.env.MASTRA_STUDIO_PATH;
  }

  let __dirname: string = '.';
  if (import.meta.url) {
    const __filename = fileURLToPath(import.meta.url);
    __dirname = dirname(__filename);
  }

  const studioPath = process.env.MASTRA_STUDIO_PATH || join(__dirname, 'studio');
  return studioPath;
};

const STUDIO_STATIC_FILE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.map',
  '.json',
  '.txt',
  '.xml',
  '.webmanifest',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.bmp',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.wasm',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
  '.pdf',
  '.zip',
  // Document and data types a file request can carry. They are listed so a
  // missing file of one of these types 404s instead of being answered with the
  // shell, together with the plan's asset extensions above.
  '.csv',
  '.tsv',
  '.dat',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.log',
  '.md',
]);

/**
 * Classify a path that is already known to be inside the enabled Studio mount as
 * a static-file request. `studioRelativePath` is the request path with the
 * configured Studio base removed (root mounting passes the original path).
 *
 * A request is static when it lives where Studio only ever serves files from —
 * `/assets/…` (Vite's hashed chunks), a top-level hidden asset folder such as
 * `/.well-known/…`, or a top-level non-`.html` file — when its last segment ends
 * in an extension the build serves files with, or when it maps to a real file in
 * the build. A *missing* file in any of those locations must still 404 rather
 * than silently become a successful HTML response, which is what the pre-fix
 * server did for every dotted path.
 *
 * Everything else is a client-side route and reaches the injected Studio HTML
 * fallback, so `/agents/lead.agent` and `/workflows/billing.v2/graph` work on a
 * hard load, as does any route that merely *contains* a dotted segment. The
 * decision never looks at the directories the build ships: a route may sit in a
 * directory whose name the build also uses, so `/agents/lead.agent` keeps working
 * even when a real `agents/` directory is part of the Studio build.
 *
 * Trade-off (maintainer decision, 2026-11-29, #30296): with no file behind it, a
 * suffixed last segment cannot be told apart from a missing asset. The decision
 * keeps the file: a route whose *last* segment names a file type is treated as a
 * missing file, so `/agents/release.json` and `/agents/report.csv` 404 by design.
 *
 * The Studio root is normalised to an absolute path before any lookup:
 * `getStudioPath()` can return a relative value (e.g. `MASTRA_STUDIO_PATH=studio`)
 * or one with a trailing separator, and the containment check has to compare like
 * with like or every lookup misses and real nested files fall through to the
 * HTML shell.
 */
const isStudioStaticFileRequest = async (studioRelativePath: string) => {
  // Explicit `.html` routes always render the injected shell, matching the
  // pre-existing behaviour (e.g. `/index.html`, `/docs.html`).
  if (studioRelativePath.endsWith('.html')) {
    return false;
  }
  // Hashed Vite chunks and nested assets live under `/assets/`.
  if (studioRelativePath.startsWith('/assets/')) {
    return true;
  }
  // Top-level hidden asset folders such as `/.well-known/`.
  if (studioRelativePath.startsWith('/.')) {
    return true;
  }
  // A top-level file (no further `/`) that is not an explicit `.html` route.
  const withoutLeadingSlash = studioRelativePath.slice(1);
  const segments = withoutLeadingSlash.split('/');
  if (segments.length === 1 && withoutLeadingSlash.includes('.')) {
    return true;
  }

  // A terminal extension the build serves files with names a file wherever it
  // sits: `/fonts/missing.dat` is a missing asset whose 404 must be preserved,
  // and so is a path like that outside the directories the build ships. Only the
  // *last* segment counts, so a route that merely contains a dotted segment
  // (`/agents/list.v2.json/threads`) is unaffected, and taking the last non-empty
  // segment stops a trailing slash from slipping a missing asset past the check.
  const lastSegment = [...segments].reverse().find(segment => segment.length > 0) ?? '';
  const extensionIndex = lastSegment.lastIndexOf('.');
  if (
    extensionIndex > 0 &&
    extensionIndex < lastSegment.length - 1 &&
    STUDIO_STATIC_FILE_EXTENSIONS.has(lastSegment.slice(extensionIndex).toLowerCase())
  ) {
    return true;
  }

  // Nothing above can recognise a nested file without a served extension
  // (`data/robots`, `fonts/ui.custom`), so the build itself is the signal: a path
  // that maps to a real file is static, anything else is a client-side route.
  const root = resolve(getStudioPath());
  const candidates = [studioRelativePath];
  try {
    const decoded = decodeURIComponent(studioRelativePath);
    if (decoded !== studioRelativePath) {
      candidates.push(decoded);
    }
  } catch {
    // Malformed percent-encoding: fall back to the raw path.
  }

  for (const candidate of candidates) {
    const resolved = resolve(root, `.${candidate}`);
    // Never let a request escape the Studio directory.
    if (!resolved.startsWith(`${root}${sep}`)) {
      continue;
    }
    try {
      if ((await stat(resolved)).isFile()) {
        return true;
      }
    } catch {
      // Missing or unreadable file: not static.
    }
  }

  // No real file behind the path and no served extension: it is a client-side
  // route and must reach the injected Studio shell. Deliberately unconditional —
  // a route may live under a directory whose name the build also ships, so
  // `/agents/lead.agent` still serves the shell when an unrelated public file has
  // put a real `agents/` directory in the Studio build.
  return false;
};

// Use adapter type definitions
type Bindings = HonoBindings;

type Variables = HonoVariables & {
  clients: Set<{ controller: ReadableStreamDefaultController }>;
};

type SchemaApiRoute = Extract<ApiRoute, { readonly _mastraSchemaRoute: true }>;
type HonoApiRoute = Exclude<ApiRoute, SchemaApiRoute>;
type ApiRouteMiddleware = Extract<Exclude<HonoApiRoute['middleware'], undefined>, Function>;

function isSchemaApiRoute(route: ApiRoute): route is SchemaApiRoute {
  return '_mastraSchemaRoute' in route && route._mastraSchemaRoute === true;
}

const DEFAULT_CORS_ALLOW_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const DEFAULT_CORS_ALLOW_HEADERS = [
  'Content-Type',
  'Authorization',
  'A2A-Version',
  'x-mastra-client-type',
  'x-mastra-dev-playground',
];
const DEFAULT_CORS_EXPOSE_HEADERS = ['Content-Length', 'X-Requested-With'];

function getCorsConfig(serverCors: CorsOptions | false | undefined, credentialsDefault: boolean) {
  const userCors = serverCors && typeof serverCors === 'object' ? serverCors : undefined;
  const hasExplicitOrigin = !!(userCors && 'origin' in userCors && userCors.origin);
  const origin = hasExplicitOrigin
    ? userCors!.origin
    : credentialsDefault
      ? (requestOrigin: string) => requestOrigin || undefined
      : '*';
  // Reflected origins never get credentials by default; that would let any site
  // make cookie-authenticated requests. Set cors.origin to allow them.
  const credentials =
    userCors && 'credentials' in userCors ? userCors.credentials : credentialsDefault && hasExplicitOrigin;

  return {
    origin,
    allowMethods: DEFAULT_CORS_ALLOW_METHODS,
    credentials,
    maxAge: 3600,
    ...userCors,
    allowHeaders: [...DEFAULT_CORS_ALLOW_HEADERS, ...(userCors?.allowHeaders ?? [])],
    exposeHeaders: [...DEFAULT_CORS_EXPOSE_HEADERS, ...(userCors?.exposeHeaders ?? [])],
  };
}

// CORS the MCP Server Card extension requires: any origin may read the public card and its ETag.
const SERVER_CARD_CORS = {
  origin: '*',
  allowMethods: ['GET'],
  allowHeaders: ['Content-Type', 'If-None-Match'],
  exposeHeaders: ['ETag'],
  maxAge: 3600,
};

function getRouteCorsConfig(apiRoutes: ApiRoute[] | undefined, pathname: string, method: string) {
  const route = findMatchingCustomRoute(pathname, method, apiRoutes)?.route;
  return route && !isSchemaApiRoute(route) ? route.cors : undefined;
}

// Split a comma- or semicolon-separated header value only at delimiters outside a quoted string.
// RFC 9110 allows delimiters inside quoted parameter values, so `text/html;profile="x,
// application/json, y"` is one media range rather than three, and the quoted `q=0` inside
// `application/json;profile="x;q=0;y"` is part of a parameter value rather than a quality parameter.
// One pass over the value, so the cost stays linear in the header length.
const splitOnUnquoted = (headerValue: string, delimiter: string): string[] => {
  const parts: string[] = [];
  let currentPart = '';
  let quoted = false;

  for (let index = 0; index < headerValue.length; index += 1) {
    const character = headerValue.charAt(index);
    if (quoted && character === '\\') {
      // A backslash-escaped character inside a quoted string never ends it.
      currentPart += character + headerValue.charAt(index + 1);
      index += 1;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
    } else if (character === delimiter && !quoted) {
      parts.push(currentPart);
      currentPart = '';
      continue;
    }
    currentPart += character;
  }

  parts.push(currentPart);
  return parts;
};

// A client explicitly asks for a JSON payload when its Accept header carries an `application/json`
// media range that is not excluded with `q=0`. Media types are case-insensitive and their parameters
// never change the type, so `Application/JSON;charset=utf-8` matches while `application/json-seq` (a
// distinct media type) and wildcards such as `*/*` do not. Quoted parameter values are inert: their
// contents never become a media range or a quality parameter of their own.
function explicitlyAcceptsJson(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;

  return splitOnUnquoted(acceptHeader, ',').some(mediaRange => {
    const [mediaType, ...parameters] = splitOnUnquoted(mediaRange, ';');
    if (mediaType?.trim().toLowerCase() !== 'application/json') return false;

    const quality = parameters
      .map(parameter => parameter.trim().toLowerCase())
      .find(parameter => parameter.startsWith('q='));
    if (quality === undefined) return true;

    const qualityValue = Number.parseFloat(quality.slice(2));
    return Number.isNaN(qualityValue) || qualityValue > 0;
  });
}

/**
 * The opt-out value Studio's browser analytics reads: core's decision, so `DO_NOT_TRACK` and the
 * saved `mastra telemetry disable` choice apply too. Older @mastra/core versions fall back to the env var.
 */
async function studioTelemetryDisabled(): Promise<string> {
  const fallback = escapeStudioHtmlValue(process.env.MASTRA_TELEMETRY_DISABLED ?? '');
  return import('@mastra/core/telemetry')
    .then(({ getTelemetrySetting }) => (getTelemetrySetting ? (getTelemetrySetting().enabled ? '' : '1') : fallback))
    .catch(() => fallback);
}

export function getToolExports(tools: Record<string, Function>[]) {
  try {
    return tools.reduce((acc, toolModule) => {
      Object.entries(toolModule).forEach(([key, tool]) => {
        if (tool instanceof Tool) {
          acc[key] = tool;
        }
      });
      return acc;
    }, {});
  } catch (err: any) {
    console.error(
      `Failed to import tools
reason: ${err.message}
${err.stack.split('\n').slice(1).join('\n')}
    `,
      err,
    );
  }
}

export async function createHonoServer(
  mastra: Mastra,
  options: ServerBundleOptions = {
    tools: {},
  },
) {
  // Register bundled tools with Mastra so they can be used by stored agents
  // This bridges the gap between tools discovered by the CLI bundler and the Mastra instance
  if (options.tools) {
    for (const [key, tool] of Object.entries(options.tools)) {
      try {
        mastra.addTool(tool as any, key);
      } catch {
        // Tool may already be registered (e.g., if defined in Mastra config), ignore
      }
    }
  }

  // Create typed Hono app
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  const server = mastra.getServer();
  const apiPrefix = server?.apiPrefix ?? '/api';
  const a2aTaskStore = new InMemoryTaskStore();
  const routes = server?.apiRoutes;

  // Pre-process routes: bake describeRoute (OpenAPI metadata) into route middleware
  // so the adapter handles it as normal middleware
  const processedRoutes: ApiRoute[] | undefined = routes?.map(route => {
    if (isSchemaApiRoute(route)) {
      return route;
    }

    if (route.openapi) {
      const existingMiddleware = route.middleware
        ? Array.isArray(route.middleware)
          ? route.middleware
          : [route.middleware]
        : [];
      return {
        ...route,
        middleware: [describeRoute(route.openapi) as unknown as ApiRouteMiddleware, ...existingMiddleware],
      };
    }
    return route;
  });

  // Store custom route auth configurations
  const customRouteAuthConfig = new Map<string, boolean>();

  if (processedRoutes) {
    for (const route of processedRoutes) {
      // By default, routes require authentication unless explicitly set to false
      const requiresAuth = route.requiresAuth !== false;
      const routeKey = `${route.method}:${route.path}`;
      customRouteAuthConfig.set(routeKey, requiresAuth);
    }
  }

  // Set up error handling - use custom onError handler if provided, otherwise use default
  const customOnError = server?.onError;
  app.onError((err, c) => {
    if (customOnError) {
      return customOnError(err, c as unknown as Parameters<typeof customOnError>[1]);
    }
    return errorHandler(err, c, options.isDev);
  });

  // Define body limit options
  const bodyLimitOptions = {
    maxSize: server?.bodySizeLimit ?? 4.5 * 1024 * 1024, // 4.5 MB,
    onError: () => ({ error: 'Request body too large' }),
  };

  // Create server adapter with all configuration
  const honoServerAdapter = new MastraServer({
    app,
    mastra,
    tools: options.tools,
    taskStore: a2aTaskStore,
    bodyLimitOptions,
    openapiPath: options?.isDev || server?.build?.openAPIDocs ? '/openapi.json' : undefined,
    customRouteAuthConfig,
    customApiRoutes: processedRoutes,
    prefix: apiPrefix,
    mcpOptions: server?.mcpOptions,
    waitUntil: options.waitUntil,
  });

  // Register context middleware FIRST - this sets mastra, requestContext, tools, taskStore in context
  // Cast needed due to Hono type variance - safe because registerContextMiddleware is generic
  honoServerAdapter.registerContextMiddleware();

  // Apply custom server middleware from Mastra instance
  const serverMiddleware = mastra.getServerMiddleware?.();

  if (serverMiddleware && serverMiddleware.length > 0) {
    for (const m of serverMiddleware) {
      // Wrap with skipIfFrameworkPublic so user middleware cannot 401 routes
      // the framework declared public via `requiresAuth: false`
      // (e.g. Studio sign-in endpoints like /api/auth/capabilities).
      app.use(m.path, skipIfFrameworkPublic(m.handler));
    }
  }

  // Browser stream WebSocket setup - MUST be before CORS middleware
  // to avoid "can't modify immutable headers" error on WebSocket upgrade
  // This is async because it dynamically imports ws to avoid
  // bundling ws into user code. Returns null if ws is not available.
  //
  // Only an explicitly configured origin is enforced on the WebSocket upgrade;
  // `getCorsConfig` applies the same permissive default (reflect or `*`) below, so
  // an install without an origin allowlist keeps working across origins.
  const browserStreamOrigins =
    server?.cors && typeof server.cors === 'object' && 'origin' in server.cors ? server.cors.origin : undefined;

  const browserStreamSetup =
    options.browserStream === false
      ? null
      : await setupBrowserStream(app, {
          mastra,
          allowedOrigins: browserStreamOrigins,
          getToolset: async (agentId: string) => {
            // Look up agent and return its browser if configured.
            // First try the runtime registry (code-defined + previously hydrated agents),
            // then fall back to the editor for stored agents (hydrates on first access).
            // Agent-level SDK browsers live on `agent.browser`; CLI providers
            // (e.g. @mastra/browser-viewer) live on the agent's workspace.
            const resolveBrowser = async (agent: Agent | undefined | null) => {
              if (!agent) return undefined;
              if (agent.browser) return agent.browser;
              try {
                const workspace = await agent.getWorkspace();
                return workspace?.browser;
              } catch {
                return undefined;
              }
            };

            try {
              const runtimeAgent = mastra.getAgentById(agentId);
              if (runtimeAgent) {
                return await resolveBrowser(runtimeAgent);
              }
            } catch {
              // Agent not in runtime registry — try stored agents via editor
            }

            try {
              const storedAgent = await mastra.getEditor?.()?.agent.getById(agentId);
              return await resolveBrowser(storedAgent);
            } catch {
              return undefined;
            }
          },
          apiPrefix,
        });

  // Fallback session probe when browser streaming isn't available
  // (ws not installed, disabled by deployer, or serverless environment).
  // Lets the client decide not to open a WS instead of failing the upgrade.
  if (!browserStreamSetup) {
    app.get(`${apiPrefix}/agents/:agentId/browser/session`, c =>
      c.json({ hasSession: false, screencastAvailable: false }),
    );
  }

  // Global CORS config
  if (server?.cors === false) {
    app.use('*', timeout(server?.timeout ?? 3 * 60 * 1000));
  } else {
    const hasAuth = !!server?.auth;
    // The card's wildcard CORS applies only while the card is served; otherwise its path keeps the configured CORS.
    const serverCardPath = isBuiltinMCPServerCardServed(mastra)
      ? `${apiPrefix}${resolveServerRoute(BUILTIN_MCP_SERVER_CARD_ROUTE, mastra, SERVER_ROUTES).path}`
      : undefined;
    app.use('*', timeout(server?.timeout ?? 3 * 60 * 1000), async (c, next) => {
      const pathname = new URL(c.req.url).pathname;
      const method =
        c.req.method === 'OPTIONS' ? (c.req.header('Access-Control-Request-Method') ?? c.req.method) : c.req.method;
      const routeCors = getRouteCorsConfig(processedRoutes, pathname, method);
      if (!routeCors && pathname === serverCardPath) return cors(SERVER_CARD_CORS)(c, next);

      const corsOptions = routeCors ? getCorsConfig(routeCors, false) : getCorsConfig(server?.cors, hasAuth);
      return cors(corsOptions as unknown as Parameters<typeof cors>[0])(c, next);
    });
  }

  // Health check endpoint (before auth middleware so it's publicly accessible)
  app.get(
    '/health',
    describeRoute({
      description: 'Health check endpoint',
      tags: ['system'],
      responses: {
        200: {
          description: 'Service is healthy',
        },
      },
    }),
    healthHandler,
  );

  if (options?.isDev && options.studio) {
    app.get('/api/learning/*', agentLearningProxyHandler);
  }

  if (options?.isDev || server?.build?.swaggerUI) {
    app.get(
      apiPrefix,
      describeRoute({
        description: 'API Welcome Page',
        tags: ['system'],
        responses: {
          200: {
            description: 'Success',
          },
        },
      }),
      rootHandler,
    );
  }

  // Validate EE license before starting (checks RBAC config vs license)
  await honoServerAdapter.validateEELicense();

  // Register auth middleware (authentication and authorization)
  // This is handled by the server adapter now
  honoServerAdapter.registerAuthMiddleware();

  if (server?.middleware) {
    const normalizedMiddlewares = Array.isArray(server.middleware) ? server.middleware : [server.middleware];
    const middlewares = normalizedMiddlewares.map(middleware => {
      if (typeof middleware === 'function') {
        return {
          path: '*',
          handler: middleware,
        };
      }

      return middleware;
    });

    for (const middleware of middlewares) {
      // Wrap with skipIfFrameworkPublic so user middleware cannot 401 routes
      // the framework declared public via `requiresAuth: false`
      // (e.g. Studio sign-in endpoints like /api/auth/capabilities).
      app.use(middleware.path, skipIfFrameworkPublic(middleware.handler as unknown as HonoMiddlewareHandler));
    }
  }

  // Register custom API routes via the adapter (auth + middleware handled uniformly)
  await honoServerAdapter.registerCustomApiRoutes();

  if (server?.build?.apiReqLogs) {
    app.use(logger());
  }

  // Register adapter routes (adapter was created earlier with configuration)
  // Cast needed due to Hono type variance - safe because registerRoutes is generic
  await honoServerAdapter.registerRoutes();

  if (options?.isDev || server?.build?.swaggerUI) {
    // Warn if Swagger UI is enabled but OpenAPI docs are not in production
    if (!options?.isDev && server?.build?.swaggerUI && !server?.build?.openAPIDocs) {
      const logger = mastra.getLogger();
      logger.warn(
        'Swagger UI is enabled but OpenAPI documentation is disabled. ' +
          'The Swagger UI will not function properly without the OpenAPI endpoint. ' +
          'Please enable openAPIDocs in your server.build configuration:\n' +
          '  server: { build: { swaggerUI: true, openAPIDocs: true } }',
      );
    }

    app.get(
      '/swagger-ui',
      describeRoute({
        hide: true,
      }),
      swaggerUI({ url: `${apiPrefix}/openapi.json` }),
    );
  }

  if (options?.isDev) {
    app.post(
      '/__restart-active-workflow-runs',
      describeRoute({
        hide: true,
      }),
      restartAllActiveWorkflowRunsHandler,
    );
  }

  const serverOptions = mastra.getServer();
  const studioBasePath = normalizeStudioBase(serverOptions?.studioBase ?? '/');
  // Production replicas must not be mistaken for dev-server restarts.
  const devServerInstanceId = options?.isDev ? globalThis.crypto.randomUUID() : undefined;

  if (options?.studio) {
    const studioControlRoutes: ServerRoute[] = [
      {
        method: 'GET',
        path: '/refresh-events',
        responseType: 'datastream-response',
        handler: async ({ abortSignal }) => handleClientsRefreshRequest(abortSignal, devServerInstanceId),
      },
      {
        method: 'POST',
        path: '/__refresh',
        responseType: 'json',
        handler: async () => getTriggerClientsRefreshPayload(),
      },
      {
        method: 'GET',
        path: '/__hot-reload-status',
        responseType: 'json',
        handler: async () => ({
          disabled: isHotReloadDisabled(),
          timestamp: new Date().toISOString(),
        }),
      },
    ];

    for (const route of studioControlRoutes) {
      customRouteAuthConfig.set(`${route.method}:${studioBasePath}${route.path}`, !options.isDev);
      await honoServerAdapter.registerRoute(app, route, { prefix: studioBasePath });
    }

    // Enable gzip/deflate compression for studio static assets only
    app.use(`${studioBasePath}/assets/*`, compress());

    // Studio routes - these should come after API routes
    // Serve static assets from studio directory
    // Note: Vite builds with base: './' so all asset URLs are relative
    // The <base href> tag in index.html handles path resolution for the SPA
    const studioPath = getStudioPath();
    app.use(
      `${studioBasePath}/assets/*`,
      serveStatic({
        root: join(studioPath, 'assets'),
        rewriteRequestPath: path => {
          // Remove the basePath AND /assets prefix to get the actual file path
          // Example: /custom-path/assets/style.css -> /style.css -> ./studio/assets/style.css
          let rewritten = path;
          if (studioBasePath && rewritten.startsWith(studioBasePath)) {
            rewritten = rewritten.slice(studioBasePath.length);
          }
          // Remove the /assets prefix since root is already './studio/assets'
          if (rewritten.startsWith('/assets')) {
            rewritten = rewritten.slice('/assets'.length);
          }
          return rewritten;
        },
      }),
    );
  }

  // Dynamic HTML handler - this must come before static file serving
  app.get('*', async (c, next) => {
    const requestPath = c.req.path;

    // Skip if it's an API route
    if (
      requestPath === apiPrefix ||
      requestPath.startsWith(`${apiPrefix}/`) ||
      requestPath.startsWith('/swagger-ui') ||
      requestPath.startsWith('/openapi.json')
    ) {
      return await next();
    }

    // Factory serves its optional JSON APIs under /web and only mounts them when Platform
    // credentials are configured. An unmatched /web request from a client that explicitly accepts
    // JSON must fall through to the ordinary 404 instead of the Studio/welcome HTML below, which
    // would otherwise answer a missing API route with a false HTML 200 (#30943). Match /web exactly
    // or as a /web/ prefix so unrelated paths like /webhooks are untouched.
    if ((requestPath === '/web' || requestPath.startsWith('/web/')) && explicitlyAcceptsJson(c.req.header('Accept'))) {
      return await next();
    }

    // Only serve studio for routes matching the configured base path
    const isStudioRoute =
      studioBasePath === '' || requestPath === studioBasePath || requestPath.startsWith(`${studioBasePath}/`);
    const servesStudio = Boolean(options?.studio && isStudioRoute);

    // Static-file boundary. Inside Studio a path is a file when it lives where
    // Studio serves files from — `/assets/…`, top-level hidden asset folders and
    // top-level non-`.html` files — when its last segment names an extension in
    // `STUDIO_STATIC_FILE_EXTENSIONS`, or when it maps to a real file in the
    // build. A dotted client-side route such as `/agents/lead.agent` therefore
    // reaches the SPA shell, while `/agents/release.json` 404s by design, exactly
    // like the missing asset `/fonts/missing.css`. Outside Studio the legacy
    // "any dotted path" skip is kept verbatim.
    if (servesStudio) {
      if (await isStudioStaticFileRequest(requestPath.slice(studioBasePath.length))) {
        return await next();
      }
    } else if (requestPath.includes('.') && !requestPath.endsWith('.html')) {
      return await next();
    }

    if (servesStudio) {
      // For HTML routes, serve index.html with dynamic replacements
      const studioPath = getStudioPath();
      let indexHtml = await readFile(join(studioPath, 'index.html'), 'utf-8');

      // Inject the server configuration into index.html placeholders
      const port = serverOptions?.port ?? (Number(process.env.PORT) || 4111);
      const hideCloudCta = process.env.MASTRA_HIDE_CLOUD_CTA === 'true';
      const bindHost = serverOptions?.host ?? process.env.MASTRA_HOST;
      const host = bindHost ?? 'localhost';
      const key =
        serverOptions?.https?.key ??
        (process.env.MASTRA_HTTPS_KEY ? Buffer.from(process.env.MASTRA_HTTPS_KEY, 'base64') : undefined);
      const cert =
        serverOptions?.https?.cert ??
        (process.env.MASTRA_HTTPS_CERT ? Buffer.from(process.env.MASTRA_HTTPS_CERT, 'base64') : undefined);
      const protocol = key && cert ? 'https' : 'http';
      // Studio host/protocol/port for Studio URL injection — allows bind address
      // (e.g. 0.0.0.0) to differ from the domain browsers should connect to
      const studioHost = serverOptions?.studioHost ?? host;
      const studioProtocol = serverOptions?.studioProtocol ?? protocol;
      const studioPort = serverOptions?.studioPort ?? port;

      const cloudApiEndpoint = process.env.MASTRA_CLOUD_API_ENDPOINT || '';
      const experimentalFeatures = process.env.EXPERIMENTAL_FEATURES === 'true' ? 'true' : 'false';
      const experimentalUI = process.env.MASTRA_EXPERIMENTAL_UI === 'true' ? 'true' : 'false';
      const templatesEnabled = process.env.MASTRA_TEMPLATES === 'true' ? 'true' : 'false';
      const agentSignals = process.env.MASTRA_AGENT_SIGNALS === 'false' ? 'false' : 'true';
      const signalsUI = process.env.MASTRA_SIGNALS_UI === 'true' ? 'true' : 'false';
      const organizationId = process.env.MASTRA_ORGANIZATION_ID || '';
      const platformProjectId = process.env.MASTRA_PLATFORM_PROJECT_ID || '';
      const platformObservabilityEndpoint = process.env.MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT || '';
      const requestContextPresets = process.env.MASTRA_REQUEST_CONTEXT_PRESETS || '';

      const autoDetectUrl = process.env.MASTRA_AUTO_DETECT_URL === 'true';

      indexHtml = injectStudioHtmlConfig(indexHtml, {
        host: `'${studioHost}'`,
        port: `'${studioPort}'`,
        protocol: `'${studioProtocol}'`,
        apiPrefix: `'${serverOptions?.apiPrefix ?? '/api'}'`,
        basePath: studioBasePath,
        hideCloudCta: `'${hideCloudCta}'`,
        cloudApiEndpoint: `'${escapeStudioHtmlValue(cloudApiEndpoint)}'`,
        experimentalFeatures: `'${experimentalFeatures}'`,
        templates: `'${templatesEnabled}'`,
        telemetryDisabled: `'${await studioTelemetryDisabled()}'`,
        requestContextPresets: `'${escapeStudioHtmlValue(requestContextPresets)}'`,
        experimentalUI: `'${experimentalUI}'`,
        agentSignals: `'${agentSignals}'`,
        signalsUI: `'${signalsUI}'`,
        organizationId: `'${escapeStudioHtmlValue(organizationId)}'`,
        platformProjectId: `'${escapeStudioHtmlValue(platformProjectId)}'`,
        platformObservabilityEndpoint: `'${escapeStudioHtmlValue(platformObservabilityEndpoint)}'`,
        autoDetectUrl: `'${autoDetectUrl}'`,
        devServerInstanceId: JSON.stringify(devServerInstanceId ?? ''),
      });

      return c.newResponse(indexHtml, 200, { 'Content-Type': 'text/html' });
    }

    return c.newResponse(welcomeHtml(apiPrefix), 200, { 'Content-Type': 'text/html' });
  });

  if (options?.studio) {
    // Serve extra static files from studio directory (this comes after HTML handler)
    const studioRootPath = getStudioPath();
    const studioPath = studioBasePath ? `${studioBasePath}/*` : '*';
    app.use(
      studioPath,
      serveStatic({
        root: studioRootPath,
        rewriteRequestPath: path => {
          // Remove the basePath prefix if present
          if (studioBasePath && path.startsWith(studioBasePath)) {
            return path.slice(studioBasePath.length);
          }
          return path;
        },
      }),
    );
  }

  // Attach injectWebSocket to app for backwards compatibility
  // Consumers can use app directly, and optionally call app.injectWebSocket(server) for browser streaming
  (app as any).injectWebSocket = browserStreamSetup?.injectWebSocket;

  return app;
}

export async function createNodeServer(mastra: Mastra, options: ServerBundleOptions = { tools: {} }) {
  const app = await createHonoServer(mastra, options);
  const injectWebSocket = (app as any).injectWebSocket;
  const serverOptions = mastra.getServer();
  const apiPrefix = serverOptions?.apiPrefix ?? '/api';
  const drainTimeoutMs = serverOptions?.drainTimeout ?? 5000;
  if (
    serverOptions?.handleShutdownSignals !== false &&
    (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs < 0 || drainTimeoutMs > 2_147_483_647)
  ) {
    throw new RangeError('server.drainTimeout must be a finite number between 0 and 2147483647 milliseconds');
  }

  const key =
    serverOptions?.https?.key ??
    (process.env.MASTRA_HTTPS_KEY ? Buffer.from(process.env.MASTRA_HTTPS_KEY, 'base64') : undefined);
  const cert =
    serverOptions?.https?.cert ??
    (process.env.MASTRA_HTTPS_CERT ? Buffer.from(process.env.MASTRA_HTTPS_CERT, 'base64') : undefined);
  const isHttpsEnabled = Boolean(key && cert);

  const bindHost = serverOptions?.host ?? process.env.MASTRA_HOST;
  const host = bindHost ?? 'localhost';
  const port = serverOptions?.port ?? (Number(process.env.PORT) || 4111);
  const protocol = isHttpsEnabled ? 'https' : 'http';
  const studioHost = serverOptions?.studioHost ?? host;
  const studioProtocol = serverOptions?.studioProtocol ?? protocol;
  const studioPort = serverOptions?.studioPort ?? port;

  // Start counting model tokens before the first request or recovered workflow run;
  // usage is reported periodically and on shutdown (respects MASTRA_TELEMETRY_DISABLED).
  // Older @mastra/core versions don't export it, hence the optional call.
  await import('@mastra/core/telemetry')
    .then(({ startModelUsageTelemetry }) => startModelUsageTelemetry?.(mastra))
    .catch(() => {});

  const server = serve(
    {
      fetch: app.fetch,
      port,
      hostname: bindHost,
      ...(isHttpsEnabled
        ? {
            createServer: https.createServer,
            serverOptions: {
              key,
              cert,
            },
          }
        : {}),
    },
    () => {
      const logger = mastra.getLogger();
      logger.info('Mastra API running', { url: `${protocol}://${host}:${port}${apiPrefix}` });
      if (options?.studio) {
        const studioBasePath = normalizeStudioBase(serverOptions?.studioBase ?? '/');
        const studioUrl = `${studioProtocol}://${studioHost}:${studioPort}${studioBasePath}`;
        logger.info('Studio available', { url: studioUrl });
      }

      if (process.send) {
        process.send({
          type: 'server-ready',
          port,
          host,
        });
      }
    },
  );

  // Enable WebSocket support for browser streaming (if available)
  // MUST be called after serve() returns so the upgrade listener attaches to the running server
  injectWebSocket?.(server);

  // Backwards compatibility for projects running a newer deployer/CLI with an older @mastra/core.
  // TODO(v2): call `mastra.startWorkers()` unconditionally once old core versions are unsupported.
  const workerLifecycle = mastra as unknown as {
    startWorkers?: () => Promise<void>;
    startEventEngine: () => Promise<void>;
  };
  if (typeof workerLifecycle.startWorkers === 'function') {
    await workerLifecycle.startWorkers();
  } else {
    await workerLifecycle.startEventEngine();
  }

  // Fire-and-forget anonymous token usage telemetry (respects MASTRA_TELEMETRY_DISABLED).
  // Dynamic import keeps compatibility with older @mastra/core versions without the
  // `@mastra/core/telemetry` entry point.
  void import('@mastra/core/telemetry').then(({ syncUsageTelemetry }) => syncUsageTelemetry(mastra)).catch(() => {});
  void import('@mastra/core/telemetry')
    .then(({ syncFeatureUsageTelemetry }) => syncFeatureUsageTelemetry(mastra))
    .catch(() => {});

  // Graceful shutdown so in-flight requests drain and storage backends release
  // resources (e.g. DuckDB's native file lock) before the process exits. On
  // `mastra dev` hot reloads the old process is sent SIGINT; without this the
  // lock can linger and the restarted process fails with "Conflicting lock is
  // held". The drain window is configurable via `server.drainTimeout` so
  // rolling deploys can let long-running agent turns finish.
  if (serverOptions?.handleShutdownSignals !== false) {
    // Core teardown gets the drain window (for in-flight evented workflow
    // runs) plus a fixed 6.5s for the teardown itself: up to 1.5s to hand back
    // agent thread runs, then cleanup that must always run (e.g. DuckDB's file
    // lock release), but a hanging shutdown can't be allowed to block process
    // exit.
    const CORE_SHUTDOWN_TIMEOUT_MS = 6500;
    const timedOut = Symbol('shutdown-timeout');
    const race = async (work: Promise<unknown>, ms: number): Promise<unknown> => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<typeof timedOut>(resolve => {
        timeout = setTimeout(() => resolve(timedOut), ms);
      });
      try {
        return await Promise.race([work, timeoutPromise]);
      } finally {
        clearTimeout(timeout);
      }
    };
    // On Ctrl-C the terminal signals every process in the group, so when a parent such as
    // `mastra dev` or `mastra start` forwards the signal too, this process receives it twice
    // within milliseconds. Only a signal after this window is a request to force-quit.
    const DUPLICATE_SIGNAL_WINDOW_MS = 250;
    let shutdownStartedAt: number | undefined;
    const shutdown = async (signal: NodeJS.Signals) => {
      if (shutdownStartedAt !== undefined) {
        if (Date.now() - shutdownStartedAt >= DUPLICATE_SIGNAL_WINDOW_MS) {
          process.exit(1);
        }
        return;
      }
      shutdownStartedAt = Date.now();
      const logger = mastra.getLogger();
      logger.info('Shutting down Mastra server', { signal });
      try {
        // Phase 1: stop accepting new connections and wait for in-flight
        // requests (including active streams) to finish, bounded by the drain
        // window. Studio's hot-reload SSE streams never end on their own, so
        // close them first; idle keep-alive sockets would also hold the close
        // callback open, so close those explicitly (feature-detected —
        // available on Node http(s) servers since 18.2). Draining before core
        // teardown prevents storage being closed underneath in-flight
        // requests.
        const drained = new Promise<void>(resolve => {
          server.close(() => resolve());
        });
        closeRefreshStreams();
        const closeIdleConnections = () => (server as Partial<HttpServer>).closeIdleConnections?.();
        closeIdleConnections();
        // A keep-alive socket that goes idle only after its in-flight response
        // finishes is not caught by the initial sweep above — the client keeps
        // it open and the drain would stall until the full timeout. Sweep
        // periodically so the server exits as soon as work actually finishes.
        const idleSweep = setInterval(closeIdleConnections, 100);
        idleSweep.unref?.();
        try {
          if ((await race(drained, drainTimeoutMs)) === timedOut) {
            logger.warn('Mastra server drain timed out; closing remaining HTTP connections', {
              timeoutMs: drainTimeoutMs,
            });
            // Node does not include upgraded protocols such as WebSocket here;
            // those sockets are terminated when the process exits below.
            (server as Partial<HttpServer>).closeAllConnections?.();
          }
        } finally {
          clearInterval(idleSweep);
        }
      } catch (error) {
        logger.error('Error while draining Mastra server', { error });
      }

      // Phase 2: always tear down core (in-flight evented runs, workers,
      // storage), even if draining failed or timed out. The same drain window
      // bounds how long core waits for in-flight workflow runs before
      // unsubscribing from pubsub. Feature-detect for older @mastra/core
      // versions without shutdown() (older versions ignore the options arg).
      try {
        const lifecycle = mastra as unknown as {
          shutdown?: (options?: { drainTimeout?: number; drain?: 'run' | 'step' }) => Promise<void>;
        };
        if (typeof lifecycle.shutdown === 'function') {
          const coreTimeoutMs = drainTimeoutMs + CORE_SHUTDOWN_TIMEOUT_MS;
          const shutdownOptions = { drainTimeout: drainTimeoutMs, drain: serverOptions?.drain };
          if ((await race(lifecycle.shutdown(shutdownOptions), coreTimeoutMs)) === timedOut) {
            logger.warn('Mastra shutdown timed out; forcing exit', { timeoutMs: coreTimeoutMs });
          }
        }
      } catch (error) {
        logger.error('Error during Mastra shutdown', { error });
      }
      process.exit(0);
    };
    // Keep both listeners active so a later second shutdown signal can force an
    // immediate exit, regardless of whether it matches the first signal.
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
  }

  return server;
}
