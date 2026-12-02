import type { Mastra } from '@mastra/core/mastra';
import type { MastraMCPToolset, ServerMCPConfig, ServerMCPPrimitiveFilter } from '@mastra/core/server';

/** Logical id of the built-in MCP server. */
export const BUILTIN_MCP_SERVER_ID = 'mastra';
export const DEFAULT_BUILTIN_MCP_PATH = '/mcp';

const ALL_TOOLSETS: readonly MastraMCPToolset[] = [
  'agents',
  'workflows',
  'tools',
  'memory',
  'observability',
  'observability_analytics',
  'stored_agents',
];
const DEFAULT_ENUM_LIMIT = 25;

export type MCPPrimitiveKind = keyof ServerMCPPrimitiveFilter;

/** The built-in MCP config after defaults and per-request narrowing. */
export interface ResolvedBuiltinMCPConfig {
  toolsets: ReadonlySet<MastraMCPToolset>;
  readOnly: boolean;
  /** Whether to serve MCP Apps when `@mastra/mcp-apps-components` is installed. */
  apps: boolean;
  /** Whether to serve the official Mastra skills over the MCP Skills extension. */
  skills: boolean;
  /** Studio's base URL, sent to MCP Apps for "Open in Studio" links. */
  studioUrl?: string;
  enumLimit: number;
  featured: { agents: string[]; workflows: string[] };
  /**
   * Selection filter from `include` / `exclude`. `exclude` wins. Pass every name of one primitive (its `.id` and
   * registration key); it is excluded when any name is excluded, and included when any name is included.
   */
  isSelected(kind: MCPPrimitiveKind, names: string | readonly string[]): boolean;
  serverInfo: NonNullable<ServerMCPConfig['serverInfo']>;
}

const warnedOpen = new WeakSet<Mastra>();
const warnedReservedId = new WeakSet<Mastra>();
const warnedPath = new WeakSet<Mastra>();

function isDev(): boolean {
  return process.env.MASTRA_DEV === 'true';
}

function getMCPConfig(mastra: Mastra): ServerMCPConfig {
  return mastra.getServer()?.mcp ?? {};
}

/**
 * Whether the built-in MCP endpoint is served.
 *
 * `enabled: 'dev'` (the default) serves it under `mastra dev`, and otherwise only when `server.auth`
 * is configured, so a production build without auth never exposes it.
 */
export function isBuiltinMCPEnabled(mastra: Mastra): boolean {
  const { enabled = 'dev' } = getMCPConfig(mastra);
  if (enabled === false) return false;
  const hasAuth = Boolean(mastra.getServer()?.auth);
  if (enabled === true) {
    if (!hasAuth && !warnedOpen.has(mastra)) {
      warnedOpen.add(mastra);
      mastra
        .getLogger()
        ?.warn(
          'server.mcp.enabled is true but server.auth is not configured: the MCP endpoint lets anyone who can reach this server call your agents, workflows, and tools.',
        );
    }
    return true;
  }
  return isDev() || hasAuth;
}

/** Warns once when a user-registered MCP server uses the id reserved for the built-in one. */
export function warnOnReservedMCPServerId(mastra: Mastra): void {
  if (warnedReservedId.has(mastra)) return;
  warnedReservedId.add(mastra);
  if (mastra.getMCPServerById?.(BUILTIN_MCP_SERVER_ID)) {
    mastra
      .getLogger()
      ?.warn(
        `An MCP server is registered with the id "${BUILTIN_MCP_SERVER_ID}", which is reserved for the built-in Mastra MCP server. Give it another id.`,
      );
  }
}

/**
 * Path of the built-in MCP route (without the API prefix). Segments may only use URL-unreserved characters
 * (`A-Z a-z 0-9 - . _ ~`), so the endpoint URL Studio shows can be pasted into a shell or client config as-is.
 * Paths that could shadow the `/mcp/v0/servers` registry or `/mcp/:serverId/*` routes fall back to `/mcp`.
 */
export function resolveBuiltinMCPPath(mastra: Mastra): string {
  const { path } = getMCPConfig(mastra);
  if (path === undefined) return DEFAULT_BUILTIN_MCP_PATH;
  const segments = path.split('/').filter(Boolean);
  const valid =
    path.startsWith('/') &&
    segments.length > 0 &&
    segments.every(segment => /^[\w.~-]+$/.test(segment) && segment !== '.' && segment !== '..') &&
    !(segments[0] === 'mcp' && segments.length > 2);
  if (valid) return `/${segments.join('/')}`;
  if (!warnedPath.has(mastra)) {
    warnedPath.add(mastra);
    mastra
      .getLogger()
      ?.error(
        `server.mcp.path "${path}" is invalid or collides with the MCP server registry routes; using "${DEFAULT_BUILTIN_MCP_PATH}".`,
      );
  }
  return DEFAULT_BUILTIN_MCP_PATH;
}

function parseList(value: string | null | undefined): string[] | undefined {
  if (value == null) return undefined;
  return value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function parseFlag(value: string | null | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

/**
 * Resolves the config for one request. Clients may narrow toolsets with `?toolsets=` / `X-MCP-Toolsets`
 * and request read-only with `?readonly=1` / `X-MCP-Readonly`; neither can widen the configured set.
 */
export function resolveBuiltinMCPConfig(mastra: Mastra, request?: Request): ResolvedBuiltinMCPConfig {
  const config = getMCPConfig(mastra);
  let toolsets = new Set<MastraMCPToolset>((config.toolsets ?? ALL_TOOLSETS).filter(t => ALL_TOOLSETS.includes(t)));
  let readOnly = config.readOnly ?? false;

  if (request) {
    const url = new URL(request.url);
    for (const requested of [
      parseList(url.searchParams.get('toolsets')),
      parseList(request.headers.get('x-mcp-toolsets')),
    ]) {
      if (requested) toolsets = new Set([...toolsets].filter(t => requested.includes(t)));
    }
    readOnly ||= parseFlag(url.searchParams.get('readonly')) || parseFlag(request.headers.get('x-mcp-readonly'));
  }

  const { include, exclude } = config;
  return {
    toolsets,
    readOnly,
    apps: config.apps ?? true,
    skills: config.skills ?? true,
    studioUrl: resolveStudioUrl(mastra, config),
    enumLimit: config.enumLimit ?? DEFAULT_ENUM_LIMIT,
    featured: { agents: config.featured?.agents ?? [], workflows: config.featured?.workflows ?? [] },
    isSelected: (kind, names) => {
      const ids = typeof names === 'string' ? [names] : names;
      return (
        !ids.some(id => exclude?.[kind]?.includes(id)) &&
        (include?.[kind] ? ids.some(id => include[kind]!.includes(id)) : true)
      );
    },
    serverInfo: config.serverInfo ?? {},
  };
}

/** Studio's base URL for app links: `server.mcp.studioUrl`, else the local Studio under `mastra dev`. */
function resolveStudioUrl(mastra: Mastra, config: ServerMCPConfig): string | undefined {
  if (config.studioUrl === false) return undefined;
  if (config.studioUrl) return config.studioUrl.replace(/\/+$/, '');
  if (!isDev()) return undefined;
  // Resolved the way the dev server binds and logs Studio (`deployer/src/server/index.ts`), which `mastra dev`
  // drives through `PORT` / `MASTRA_HOST` when it picks a free port.
  const server = mastra.getServer();
  const bindHost = server?.host ?? process.env.MASTRA_HOST;
  const bound = bindHost && bindHost !== '0.0.0.0' && bindHost !== '::' ? bindHost : undefined;
  const name = server?.studioHost ?? bound ?? 'localhost';
  // An IPv6 address goes in brackets in a URL.
  const host = name.includes(':') && !name.startsWith('[') ? `[${name}]` : name;
  const port = server?.studioPort ?? server?.port ?? (Number(process.env.PORT) || 4111);
  const base = normalizeStudioBase(server?.studioBase ?? '/');
  // Like the dev server: HTTPS when `server.https` or `mastra dev --https` (which passes the cert in env) is set.
  const https =
    (server?.https?.key && server.https.cert) || (process.env.MASTRA_HTTPS_KEY && process.env.MASTRA_HTTPS_CERT);
  return `${server?.studioProtocol ?? (https ? 'https' : 'http')}://${host}:${port}${base}`;
}

/** Same result as the deployer's `normalizeStudioBase`, which this package can't import: `''` or `/path`. */
function normalizeStudioBase(studioBase: string): string {
  const base = studioBase.trim().replace(/\/+/g, '/').replace(/\/$/, '');
  return !base || base === '/' ? '' : base.startsWith('/') ? base : `/${base}`;
}

/** DNS-rebinding protection for `mastra dev` only; production hosts sit behind proxies and custom domains. */
export function getBuiltinMCPTransportOptions(mastra: Mastra) {
  if (!isDev()) return undefined;
  const hosts = ['localhost', '127.0.0.1', '[::1]'];
  const configuredHost = mastra.getServer()?.host;
  if (configuredHost && configuredHost !== '0.0.0.0' && configuredHost !== '::') hosts.push(configuredHost);
  return {
    enableDnsRebindingProtection: true,
    allowedHosts: hosts,
    allowedOrigins: hosts.flatMap(host => [`http://${host}`, `https://${host}`]),
  };
}

// The Server Card rules of `@mastra/mcp` (`validateServerCardOptions`), repeated here so a bad `server.mcp.card`
// fails while routes are registered without loading `@mastra/mcp`, an optional peer. config.test.ts checks both agree.
const CARD_NAME_PATTERN = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;
const CARD_MAX_TEXT = 100;

const CARD_URI_PATH_QUERY_FRAGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?#]|%[0-9A-Fa-f]{2})*$/;

/**
 * The normalized form of a concrete MCP endpoint URL for a Server Card, or `undefined` when `url` isn't one: absolute
 * http(s) with a host, no credentials, no template, and a valid RFC 3986 URI once normalized.
 */
export function toCardEndpointUrl(url: string): string | undefined {
  if (/[{}\s]/.test(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const { protocol, hostname, username, password, pathname, search, hash } = parsed;
  if ((protocol !== 'https:' && protocol !== 'http:') || !hostname || username || password) return undefined;
  if (hash.includes('#', 1)) return undefined;
  return CARD_URI_PATH_QUERY_FRAGMENT.test(pathname + search + hash) ? parsed.href : undefined;
}

// An http(s) URI per RFC 3986, matched by part (userinfo, host, port, path, query, fragment) so `@`, `[` and `]`
// are only accepted where the grammar allows them. `new URL` then checks the host itself, such as an IPv6 literal.
const CARD_HTTP_URI =
  /^https?:\/\/(?:(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*@)?(?:\[[0-9A-Fa-f:.]+\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)(?::\d*)?(?:\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})*)*(?:\?(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?(?:#(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?$/i;

/** Whether `url` is a valid card `websiteUrl`: absolute http(s) with a host, an RFC 3986 URI exactly as written. */
export function isCardWebsiteUrl(url: string): boolean {
  if (!CARD_HTTP_URI.test(url)) return false;
  try {
    return new URL(url).hostname.length > 0;
  } catch {
    return false;
  }
}

/** Whether `url` is a concrete MCP endpoint URL for a Server Card; see {@link toCardEndpointUrl}. */
export function isCardEndpointUrl(url: string): boolean {
  return toCardEndpointUrl(url) !== undefined;
}

/** Whether the built-in MCP Server Card is served: the MCP endpoint is enabled and `server.mcp.card` isn't `false`. */
export function isBuiltinMCPServerCardServed(mastra: Mastra): boolean {
  return getMCPConfig(mastra).card !== false && isBuiltinMCPEnabled(mastra);
}

/**
 * Throws when `server.mcp.card` holds a value the MCP Server Card schema rejects, so the server fails to start
 * instead of answering every card request with an error. Skipped while the card isn't served.
 */
export function validateBuiltinMCPCard(mastra: Mastra): void {
  const { card } = getMCPConfig(mastra);
  if (!card || !isBuiltinMCPServerCardServed(mastra)) return;
  const fail = (field: string, value: string, rule: string) => {
    throw new Error(`server.mcp.card.${field} ${JSON.stringify(value)} is invalid: ${rule}.`);
  };
  if (
    card.name !== undefined &&
    (card.name.length < 3 || card.name.length > 200 || !CARD_NAME_PATTERN.test(card.name))
  ) {
    fail('name', card.name, 'it must be a reverse-DNS name with exactly one slash, such as "com.example/weather"');
  }
  for (const field of ['title', 'description'] as const) {
    const value = card[field];
    // Code points, as JSON Schema counts them.
    const length = value === undefined ? 0 : Array.from(value).length;
    if (value !== undefined && (length < 1 || length > CARD_MAX_TEXT)) {
      fail(field, value, `it must be 1-${CARD_MAX_TEXT} characters, got ${length}`);
    }
  }
  if (card.url !== undefined && !isCardEndpointUrl(card.url)) {
    fail(
      'url',
      card.url,
      'it must be the absolute http(s) URL of the MCP endpoint, with a host, no credentials and no template, that is a valid RFC 3986 URI',
    );
  }
  if (card.websiteUrl !== undefined && !isCardWebsiteUrl(card.websiteUrl)) {
    fail('websiteUrl', card.websiteUrl, 'it must be an absolute http(s) URL with a host that is a valid RFC 3986 URI');
  }
}
