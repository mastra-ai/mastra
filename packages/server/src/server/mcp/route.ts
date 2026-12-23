import type { Mastra } from '@mastra/core/mastra';
import type { MCPHttpTransportResult } from '../handlers/mcp';
import { HTTPException } from '../http-exception';
import type { ServerRoute } from '../server-adapter/routes';
import { createRoute } from '../server-adapter/routes/route-builder';
import {
  BUILTIN_MCP_SERVER_ID,
  DEFAULT_BUILTIN_MCP_PATH,
  getBuiltinMCPTransportOptions,
  isBuiltinMCPEnabled,
  isBuiltinMCPServerCardServed,
  toCardEndpointUrl,
  resolveBuiltinMCPConfig,
  resolveBuiltinMCPPath,
  validateBuiltinMCPCard,
  warnOnReservedMCPServerId,
} from './config';

let requestStateKey: Uint8Array | undefined;

/**
 * Signs `input_required` continuation state. No built-in tool suspends, so the key is never used to resume a
 * request; passing one keeps MCPServer from warning about its per-process default on every request.
 * Created on first use: Cloudflare Workers refuses to start a Worker that generates random values in global scope.
 */
function getRequestStateKey(): Uint8Array {
  return (requestStateKey ??= globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

const MISSING_MCP_MESSAGE = 'Built-in MCP server needs @mastra/mcp: npm install @mastra/mcp';
const reportedMissingMCP = new WeakSet<Mastra>();

/** Whether `error` (or an error it wraps) says `@mastra/mcp` itself can't be resolved, not a module inside it. */
export function isMissingMCPPackage(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (
      (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') &&
      /Cannot find (package|module) '@mastra\/mcp'/.test(current.message)
    ) {
      return true;
    }
    // Cloudflare Workers (workerd) throws a plain Error without a `code`.
    if (/^No such module "@mastra\/mcp"/.test(current.message)) {
      return true;
    }
  }
  return false;
}

/**
 * Loads `@mastra/mcp` (an optional peer dependency) on the first MCP request, so apps that never serve the
 * built-in MCP endpoint don't load the MCP SDK at startup. The only other import is the descriptor route's
 * install check (./descriptor), which runs when Studio opens the MCP Servers page on an enabled server.
 * When the package isn't installed the endpoint answers 501.
 * The catalogue is loaded here as well: it imports the server adapter, which imports this route.
 */
async function loadBuiltinMCP(mastra: Mastra) {
  const mcp = await importMCP(mastra);
  const { buildBuiltinMCPTools } = await import('./catalogue');
  return { MCPServer: mcp.MCPServer, buildBuiltinMCPTools };
}

/** Imports `@mastra/mcp`, answering 501 when it isn't installed. */
async function importMCP(mastra: Mastra): Promise<typeof import('@mastra/mcp')> {
  let mcp: typeof import('@mastra/mcp');
  try {
    // Keep this import directly inside `try`: bundlers such as wrangler's esbuild only accept an unresolvable
    // dynamic import there, so moving it out breaks builds of apps that don't install @mastra/mcp.
    mcp = await import('@mastra/mcp');
  } catch (error) {
    if (!isMissingMCPPackage(error)) throw error;
    if (!reportedMissingMCP.has(mastra)) {
      reportedMissingMCP.add(mastra);
      mastra.getLogger()?.error(MISSING_MCP_MESSAGE);
    }
    throw new HTTPException(501, {
      message: MISSING_MCP_MESSAGE,
      res: Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: MISSING_MCP_MESSAGE } }),
    });
  }
  return mcp;
}

/** Dispatched routes see only the bearer credential, never cookies or the Studio client-type header. */
function bearerOnly(request: Request | undefined): Request | undefined {
  if (!request) return undefined;
  const authorization = request.headers.get('authorization');
  return new Request(request.url, { method: 'GET', headers: authorization ? { authorization } : {} });
}

/**
 * Streamable HTTP endpoint of the built-in Mastra MCP server (`/api/mcp` by default).
 *
 * Every request gets its own protocol engine holding only the tools this caller may use. Tool calls run
 * the backing server routes in-process with this request's RequestContext.
 */
export const BUILTIN_MCP_HTTP_ROUTE: ServerRoute = createRoute({
  method: 'ALL',
  path: DEFAULT_BUILTIN_MCP_PATH,
  responseType: 'mcp-http',
  summary: 'Mastra MCP server',
  description: 'Streamable HTTP endpoint of the built-in MCP server exposing agents, workflows, and tools',
  tags: ['MCP'],
  requiresAuth: true,
  requiresPermission: 'mcp:read',
  authTransport: 'bearer',
  handler: async ({
    mastra,
    requestContext,
    registeredTools,
    taskStore,
    routePrefix,
    abortSignal,
    request,
    waitUntil,
  }): Promise<MCPHttpTransportResult> => {
    if (!isBuiltinMCPEnabled(mastra)) {
      throw new HTTPException(404, { message: 'Not Found' });
    }
    const config = resolveBuiltinMCPConfig(mastra, request);
    const { MCPServer, buildBuiltinMCPTools } = await loadBuiltinMCP(mastra);
    const tools = await buildBuiltinMCPTools(
      {
        mastra,
        requestContext,
        registeredTools,
        taskStore,
        routePrefix,
        abortSignal,
        request: bearerOnly(request),
        waitUntil,
        mcpRoute: BUILTIN_MCP_HTTP_ROUTE,
      },
      config,
    );
    const { serverInfo } = config;
    const server = new MCPServer({
      id: BUILTIN_MCP_SERVER_ID,
      name: serverInfo.name ?? 'Mastra',
      version: serverInfo.version ?? '1.0.0',
      title: serverInfo.title,
      instructions: serverInfo.instructions,
      tools,
      skills: config.skills ? OFFICIAL_SKILLS : undefined,
      legacy: 'stateless',
      requestState: { key: getRequestStateKey() },
    });
    server.__setLogger(mastra.getLogger());
    return {
      server,
      httpPath: getBuiltinMCPMountedPath(mastra),
      mcpOptions: getBuiltinMCPTransportOptions(mastra),
    };
  },
});

const BUILTIN_MCP_CARD_DESCRIPTION = 'Mastra server exposing agents, workflows, and tools over MCP';

/**
 * MCP Server Card (SEP-2127) of the built-in MCP server, at `<mounted path>/server-card`. Public: it carries only
 * the server's identity, endpoint URL, and protocol versions, never tools, capabilities, or anything per user.
 */
export const BUILTIN_MCP_SERVER_CARD_ROUTE: ServerRoute = createRoute({
  // ALL so the card answers its own CORS preflight (a browser sends one when a script sets If-None-Match); other
  // methods get 405 from serverCardResponse.
  method: 'ALL',
  path: `${DEFAULT_BUILTIN_MCP_PATH}/server-card`,
  // A Response so the card can carry its own media type, CORS, caching, and ETag headers.
  responseType: 'datastream-response',
  summary: 'Mastra MCP server card',
  description: 'MCP Server Card describing the built-in MCP endpoint, for discovery before connecting',
  tags: ['MCP'],
  requiresAuth: false,
  handler: async ({ mastra, routePrefix, request }) => {
    const mcpConfig = mastra.getServer()?.mcp;
    if (!isBuiltinMCPServerCardServed(mastra)) throw new HTTPException(404, { message: 'Not Found' });
    const mcp = await importMCP(mastra);
    // `@mastra/mcp` versions before these Server Card helpers.
    if (typeof mcp.serverCardProtocolVersions !== 'function') throw new HTTPException(404, { message: 'Not Found' });
    // Not `false`: the card is served.
    const { url: cardUrl, ...overrides } = mcpConfig?.card || {};
    const serverInfo = mcpConfig?.serverInfo ?? {};
    const name = serverInfo.name ?? 'Mastra';
    const requestUrl = request?.url ?? `http://localhost${routePrefix ?? ''}${BUILTIN_MCP_SERVER_CARD_ROUTE.path}`;
    // An invalid `oauth.resource` is only logged at startup, so it can't be trusted as the card's endpoint.
    const resource = mcpConfig?.oauth?.resource;
    // Validated at startup (`card.url`) or here (`oauth.resource`); emitted normalized, as the schema's `uri` expects.
    const pinnedUrl = toCardEndpointUrl(cardUrl ?? resource ?? '');
    const url = pinnedUrl ?? `${new URL(requestUrl).origin}${routePrefix ?? ''}${getBuiltinMCPMountedPath(mastra)}`;
    const card = mcp.createServerCard({
      ...overrides,
      name:
        overrides.name ?? (mcp.isServerCardName(name) ? name : mcp.defaultServerCardName(url, BUILTIN_MCP_SERVER_ID)),
      version: serverInfo.version ?? '1.0.0',
      description: overrides.description ?? BUILTIN_MCP_CARD_DESCRIPTION,
      title: overrides.title ?? mcp.toServerCardText(serverInfo.title, name),
      // The built-in MCP route runs its MCPServer with `legacy: 'stateless'`.
      remotes: [
        { type: 'streamable-http', url, supportedProtocolVersions: mcp.serverCardProtocolVersions('stateless') },
      ],
    });
    // A card derived from the request's Host may differ per Host: shared caches revalidate it with the ETag.
    return mcp.serverCardResponse(card, request ?? new Request(requestUrl), {
      cacheControl: pinnedUrl ? undefined : 'no-cache',
    });
  },
});

let officialSkillFiles: Promise<Readonly<Record<string, string>>> | undefined;

/** The vendored skill contents (~150 KB), loaded on the first skills request rather than at startup. */
function loadOfficialSkillFiles(): Promise<Readonly<Record<string, string>>> {
  return (officialSkillFiles ??= import('./official-skills.generated').then(
    module => module.OFFICIAL_SKILL_FILES,
    error => {
      officialSkillFiles = undefined;
      throw error;
    },
  ));
}

/**
 * The official Mastra skills, vendored by `pnpm sync:mastra-skills` and read as a filesystem so their
 * contents load lazily. One object for every request, so `MCPServer` builds their digests once. They
 * change only with a release, so clients may cache them.
 */
const OFFICIAL_SKILLS = {
  files: {
    async readdir(dir: string) {
      const prefix = dir === '.' || dir === '' ? '' : `${dir}/`;
      const entries = new Map<string, 'file' | 'directory'>();
      for (const path of Object.keys(await loadOfficialSkillFiles())) {
        if (!path.startsWith(prefix)) continue;
        const [name, ...rest] = path.slice(prefix.length).split('/');
        entries.set(name!, rest.length > 0 ? 'directory' : 'file');
      }
      if (entries.size === 0) throw new Error(`Directory not found: ${dir}`);
      return [...entries].map(([name, type]) => ({ name, type }));
    },
    async readFile(path: string) {
      const content = (await loadOfficialSkillFiles())[path];
      if (content === undefined) throw new Error(`File not found: ${path}`);
      return content;
    },
  },
  cacheHint: { ttlMs: 60 * 60 * 1000, cacheScope: 'public' as const },
};

const mountedPaths = new WeakMap<Mastra, string>();

/** Path the built-in MCP route is served on (without the API prefix), after collision fallback. */
export function getBuiltinMCPMountedPath(mastra: Mastra): string {
  return mountedPaths.get(mastra) ?? resolveBuiltinMCPPath(mastra);
}

const warnedCollision = new WeakSet<Mastra>();

/** Whether `path` would be served by `route` (`:param` matches one segment, `*` the rest). */
function routeMatches(route: ServerRoute, path: string): boolean {
  const pattern = route.path
    .split('/')
    .map(segment =>
      segment === '*' ? '.*' : segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  return new RegExp(`^${pattern}/?$`).test(path);
}

/**
 * Returns the route as it is mounted for this Mastra instance: the built-in MCP route moves to
 * `server.mcp.path` and its Server Card route follows it; every other route is returned unchanged.
 * Adapters call this while registering `routes`, so the reserved-id warning and path collisions are reported at
 * startup. A `server.mcp.path` that any of `routes` would also serve falls back to `/mcp`.
 */
export function resolveServerRoute(
  route: ServerRoute,
  mastra: Mastra,
  routes: readonly ServerRoute[] = [],
): ServerRoute {
  if (route === BUILTIN_MCP_SERVER_CARD_ROUTE) {
    validateBuiltinMCPCard(mastra);
    const path = `${resolveServerRoute(BUILTIN_MCP_HTTP_ROUTE, mastra, routes).path}/server-card`;
    return path === route.path ? route : { ...route, path };
  }
  if (route !== BUILTIN_MCP_HTTP_ROUTE) return route;
  warnOnReservedMCPServerId(mastra);
  let path = resolveBuiltinMCPPath(mastra);
  const taken = routes.find(
    other => other !== BUILTIN_MCP_HTTP_ROUTE && other !== BUILTIN_MCP_SERVER_CARD_ROUTE && routeMatches(other, path),
  );
  if (taken && path !== DEFAULT_BUILTIN_MCP_PATH) {
    if (!warnedCollision.has(mastra)) {
      warnedCollision.add(mastra);
      mastra
        .getLogger()
        ?.error(
          `server.mcp.path "${path}" collides with the ${taken.method} ${taken.path} route; using "${DEFAULT_BUILTIN_MCP_PATH}".`,
        );
    }
    path = DEFAULT_BUILTIN_MCP_PATH;
  }
  mountedPaths.set(mastra, path);
  return path === route.path ? route : { ...route, path };
}
