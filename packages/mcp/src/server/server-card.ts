/**
 * MCP Server Cards (SEP-2127, `io.modelcontextprotocol/server-card`): a public, static document describing a remote
 * MCP server so clients and registries can discover it before connecting. Field names, limits, media type, CORS and
 * caching follow https://github.com/modelcontextprotocol/experimental-ext-server-card (commit 28db12c).
 */

import { createHash } from 'node:crypto';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';

import { MCP_PROTOCOL_VERSION } from './types';

/** The only `$schema` value a v1 Server Card may carry. */
export const SERVER_CARD_SCHEMA_URL = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
/** Media type Server Cards are served with. */
export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
/** Suffix of the reserved Server Card location: `GET <streamable-http-url>/server-card`. */
export const SERVER_CARD_PATH_SUFFIX = '/server-card';
/** Cache policy the extension recommends for a card whose contents don't depend on the request. */
export const SERVER_CARD_CACHE_CONTROL = 'public, max-age=3600';

const NAME_PATTERN = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;
const MAX_TEXT = 100;
const MAX_NAME = 200;

/** Repository metadata for the server's source code. */
export interface ServerCardRepository {
  /** Repository URL for browsing source code. */
  url: string;
  /** Hosting service, such as `github`. */
  source: string;
  /** Relative path from the repository root to the server in a monorepo. */
  subfolder?: string;
  /** Repository identifier from the hosting service. */
  id?: string;
}

/** An icon a client can show for the server. */
export interface ServerCardIcon {
  /** An `https:` URL or a `data:` URI. */
  src: string;
  mimeType?: string;
  /** Sizes such as `['48x48']`, or `['any']` for scalable formats. */
  sizes?: string[];
  theme?: 'light' | 'dark';
}

/** A user-supplied or pre-set value for a remote's URL variables and headers. */
export interface ServerCardInput {
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  format?: 'string' | 'number' | 'boolean' | 'filepath';
  default?: string;
  placeholder?: string;
  value?: string;
  choices?: string[];
}

/** A named {@link ServerCardInput}, used for HTTP headers. */
export interface ServerCardKeyValueInput extends ServerCardInput {
  name: string;
  variables?: Record<string, ServerCardInput>;
}

/** How to connect to one HTTP endpoint of the server. */
export interface ServerCardRemote {
  type: 'streamable-http' | 'sse';
  url: string;
  headers?: ServerCardKeyValueInput[];
  variables?: Record<string, ServerCardInput>;
  supportedProtocolVersions?: string[];
  extensionsInfo?: Record<string, Record<string, unknown>>;
}

/** A v1 MCP Server Card. */
export interface ServerCard {
  $schema: typeof SERVER_CARD_SCHEMA_URL;
  /** Reverse-DNS name with exactly one slash, such as `com.example/weather`. */
  name: string;
  version: string;
  /** 1–100 characters. */
  description: string;
  /** 1–100 characters. */
  title?: string;
  websiteUrl?: string;
  repository?: ServerCardRepository;
  icons?: ServerCardIcon[];
  remotes?: ServerCardRemote[];
  _meta?: Record<string, unknown>;
}

/** Values that override what a server derives for its Server Card. */
export interface MCPServerCardOptions {
  /**
   * Reverse-DNS name with exactly one slash, such as `com.example/weather`. Defaults to the server name when it
   * already has that form, otherwise to the endpoint's host in reverse-DNS order and the server id
   * (`com.example.mcp/my-server` for `https://mcp.example.com/mcp`).
   */
  name?: string;
  /** Display name, 1–100 characters. Defaults to the server's `title`, then its `name`. */
  title?: string;
  /** 1–100 characters. Defaults to the server's `description`, shortened to 100 characters. */
  description?: string;
  /** Defaults to the server's `websiteUrl`. */
  websiteUrl?: string;
  /** Defaults to the server's `repository`. */
  repository?: ServerCardRepository;
  /** Defaults to the server's `icons`. */
  icons?: ServerCardIcon[];
  /**
   * Public URL of the Streamable HTTP endpoint, such as `https://mcp.example.com/mcp`: absolute http(s) with a host,
   * not a template. Defaults to the URL the card
   * was requested under, minus the `/server-card` suffix. Set it when the server runs behind a proxy, so the card
   * names the public endpoint and can be cached by shared caches.
   */
  url?: string;
}

/** Everything a Server Card is built from. */
export interface CreateServerCardInput extends Omit<MCPServerCardOptions, 'url'> {
  /** Required when the server has no explicit reverse-DNS name; see {@link MCPServerCardOptions.name}. */
  name: string;
  version: string;
  description: string;
  remotes?: ServerCardRemote[];
}

/**
 * Card text from server metadata: the first candidate that isn't blank, with whitespace collapsed and shortened to
 * the Server Card's 100-character limit. `undefined` when every candidate is blank.
 */
export function toServerCardText(...candidates: (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    // Code points, as JSON Schema counts them, so a surrogate pair is never split.
    const chars = Array.from(candidate?.trim().replace(/\s+/g, ' ') ?? '');
    if (chars.length > 0) return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT - 1).join('')}…` : chars.join('');
  }
  return undefined;
}

function assertText(field: string, value: string | undefined): void {
  if (value === undefined) return;
  const length = Array.from(value).length;
  if (length < 1 || length > MAX_TEXT) {
    throw new Error(`Server Card ${field} must be 1-${MAX_TEXT} characters, got ${length}`);
  }
}

// RFC 3986 characters allowed after the authority, as the schema's `format: uri` checks them.
const URI_PATH_QUERY_FRAGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?#]|%[0-9A-Fa-f]{2})*$/;

/**
 * The normalized form of a concrete endpoint URL for a Server Card, or `undefined` when `url` isn't one. A concrete
 * endpoint URL is absolute `http:`/`https:` with a host, carries no credentials, and is a valid RFC 3986 URI once
 * normalized. URL templates such as `{baseUrl}/mcp` aren't concrete: a card built from options has no `variables`
 * to resolve them.
 */
export function toServerCardEndpointUrl(url: string): string | undefined {
  if (/[{}\s]/.test(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const { protocol, hostname, username, password, pathname, search, hash } = parsed;
  if ((protocol !== 'https:' && protocol !== 'http:') || !hostname || username || password) return undefined;
  // A fragment may not hold a second literal `#`; `%23` is fine.
  if (hash.includes('#', 1)) return undefined;
  return URI_PATH_QUERY_FRAGMENT.test(pathname + search + hash) ? parsed.href : undefined;
}

/** Whether `url` is a concrete endpoint URL for a Server Card; see {@link toServerCardEndpointUrl}. */
export function isServerCardEndpointUrl(url: string): boolean {
  return toServerCardEndpointUrl(url) !== undefined;
}

// An http(s) URI per RFC 3986, matched by part (userinfo, host, port, path, query, fragment) so `@`, `[` and `]`
// are only accepted where the grammar allows them. `new URL` then checks the host itself, such as an IPv6 literal.
const HTTP_URI =
  /^https?:\/\/(?:(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*@)?(?:\[[0-9A-Fa-f:.]+\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)(?::\d*)?(?:\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})*)*(?:\?(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?(?:#(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*)?$/i;

/**
 * Whether `url` is a valid `websiteUrl` for a Server Card: an absolute `http:`/`https:` URL with a host that is,
 * exactly as written, an RFC 3986 URI as the schema's `uri` format checks it. It's published unchanged.
 */
export function isServerCardWebsiteUrl(url: string): boolean {
  if (!HTTP_URI.test(url)) return false;
  try {
    return new URL(url).hostname.length > 0;
  } catch {
    return false;
  }
}

/** Whether `name` is a valid Server Card name: reverse-DNS with exactly one slash, 3–200 characters. */
export function isServerCardName(name: string): boolean {
  return name.length >= 3 && name.length <= MAX_NAME && NAME_PATTERN.test(name);
}

/** Throws when `name` isn't a valid Server Card name. */
export function assertServerCardName(name: string): void {
  if (!isServerCardName(name)) {
    throw new Error(
      `Server Card name "${name}" must be a reverse-DNS name with exactly one slash, such as "com.example/weather"`,
    );
  }
}

/**
 * Checks the values a caller chose for a Server Card (`name`, `title`, `description`, `url` and `websiteUrl`), so a
 * bad override fails at configuration time.
 */
export function validateServerCardOptions(options: MCPServerCardOptions): void {
  if (options.name !== undefined) assertServerCardName(options.name);
  assertText('title', options.title);
  assertText('description', options.description);
  if (options.url !== undefined && !isServerCardEndpointUrl(options.url)) {
    throw new Error(
      `Server Card url "${options.url}" must be an absolute http(s) URL with a host, no credentials and no template, that is a valid RFC 3986 URI`,
    );
  }
  if (options.websiteUrl !== undefined && !isServerCardWebsiteUrl(options.websiteUrl)) {
    throw new Error(
      `Server Card websiteUrl "${options.websiteUrl}" must be an absolute http(s) URL with a host that is a valid RFC 3986 URI`,
    );
  }
}

/**
 * Default Server Card name for a server without a reverse-DNS name: the endpoint host in reverse-DNS order, then the
 * server id. IP addresses and single-label hosts such as `localhost` are kept as they are. When that name is over the
 * schema's 200 characters, it's shortened and ends with a hash of the full host and id, so distinct endpoints keep
 * distinct names.
 */
export function defaultServerCardName(endpointUrl: string, id: string): string {
  const { hostname } = new URL(endpointUrl);
  const isIP = /^[\d.]+$/.test(hostname) || hostname.startsWith('[');
  const namespace =
    (isIP ? (hostname.startsWith('[') ? 'localhost' : hostname) : hostname.split('.').reverse().join('.')).replace(
      /[^a-zA-Z0-9.-]/g,
      '-',
    ) || 'localhost';
  const slug = id.replace(/[^a-zA-Z0-9._-]/g, '-') || 'server';
  const name = `${namespace}/${slug}`;
  if (name.length <= MAX_NAME) return name;
  const hash = createHash('sha256').update(`${hostname}/${id}`).digest('hex').slice(0, 16);
  const shortNamespace = namespace.slice(0, 100);
  const room = MAX_NAME - shortNamespace.length - 1 - hash.length - 1;
  return `${shortNamespace}/${slug.slice(0, room)}-${hash}`;
}

/**
 * Protocol revisions an `MCPServer` Streamable HTTP endpoint negotiates, for a card's `supportedProtocolVersions`:
 * 2026-07-28, plus the SDK's 2025-era revisions (down to 2024-10-07) when it runs with `legacy: 'stateless'`.
 */
export function serverCardProtocolVersions(legacy: 'reject' | 'stateless' = 'reject'): string[] {
  return legacy === 'stateless' ? [MCP_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS] : [MCP_PROTOCOL_VERSION];
}

/**
 * Builds a Server Card. Throws when `name`, `title` or `description` break the schema's limits; shorten text taken
 * from server metadata with {@link toServerCardText} first.
 */
export function createServerCard(input: CreateServerCardInput): ServerCard {
  assertServerCardName(input.name);
  const card: ServerCard = {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: input.name,
    version: input.version,
    description: input.description,
  };
  if (input.title !== undefined) card.title = input.title;
  if (input.websiteUrl !== undefined) card.websiteUrl = input.websiteUrl;
  if (input.repository !== undefined) {
    const { url, source, subfolder, id } = input.repository;
    card.repository = { url, source, ...(subfolder !== undefined && { subfolder }), ...(id && { id }) };
  }
  if (input.icons?.length) card.icons = input.icons;
  if (input.remotes?.length) card.remotes = input.remotes;
  assertText('title', card.title);
  assertText('description', card.description);
  return card;
}

export interface ServerCardResponseOptions {
  /**
   * `Cache-Control` value. Defaults to `public, max-age=3600`. Use `no-cache` when the card is derived from the
   * request (for example its `Host`), so shared caches revalidate it with the `ETag` instead of reusing it.
   */
  cacheControl?: string;
}

/** Response headers and status for a Server Card request, independent of the HTTP framework. */
export interface ServerCardHttpResult {
  status: 200 | 204 | 304 | 405;
  headers: Record<string, string>;
  body?: string;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
} as const;

async function entityTag(body: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `"${hex.slice(0, 32)}"`;
}

/** Weak comparison (RFC 9110 §13.1.2): whether `If-None-Match` names `etag`. */
function matchesIfNoneMatch(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const opaque = etag.replace(/^W\//, '');
  return ifNoneMatch
    .split(',')
    .map(tag => tag.trim())
    .some(tag => tag === '*' || tag.replace(/^W\//, '') === opaque);
}

/**
 * Answers a request for a Server Card: `GET`/`HEAD` get the card with permissive CORS, caching headers and an `ETag`
 * (`304` when `If-None-Match` matches), `OPTIONS` gets a CORS preflight answer, other methods get `405`.
 */
export async function renderServerCard(
  card: ServerCard,
  request: { method: string; ifNoneMatch?: string | null },
  options: ServerCardResponseOptions = {},
): Promise<ServerCardHttpResult> {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    return { status: 204, headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '3600' } };
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return { status: 405, headers: { ...CORS_HEADERS, Allow: 'GET, HEAD, OPTIONS' } };
  }
  const body = JSON.stringify(card);
  const etag = await entityTag(body);
  const headers = {
    ...CORS_HEADERS,
    'Cache-Control': options.cacheControl ?? SERVER_CARD_CACHE_CONTROL,
    ETag: etag,
  };
  if (matchesIfNoneMatch(request.ifNoneMatch, etag)) return { status: 304, headers };
  return {
    status: 200,
    headers: { ...headers, 'Content-Type': SERVER_CARD_MEDIA_TYPE },
    body: method === 'HEAD' ? undefined : body,
  };
}

/** {@link renderServerCard} as a Fetch API `Response`, for hosts that serve the card themselves. */
export async function serverCardResponse(
  card: ServerCard,
  request: Request,
  options?: ServerCardResponseOptions,
): Promise<Response> {
  const result = await renderServerCard(
    card,
    { method: request.method, ifNoneMatch: request.headers.get('if-none-match') },
    options,
  );
  return new Response(result.body ?? null, { status: result.status, headers: result.headers });
}
