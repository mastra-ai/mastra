/**
 * Local Slack Web API executor for channel-app tools.
 *
 * Implements the `PlatformProxy` surface the generated Slack tool factories
 * consume, but sends every request directly to `https://slack.com/api/` with
 * a bot token resolved per call — the token of the calling agent's own
 * Mastra-minted Slack app (a `slack-channels` install), not a platform-held
 * connection credential.
 *
 * SECURITY: the generated templates under `../providers/` are vendored,
 * untrusted code. This executor is the trust boundary:
 * - The request origin is hard-pinned to {@link SLACK_API_BASE}. Endpoints
 *   must normalize to a bare Slack method name; `baseUrlOverride` is
 *   rejected. No template input can steer a request (and the bearer token)
 *   anywhere else.
 * - Connection/metadata operations throw `unsupported_operation` — no Slack
 *   template calls them today, and failing loudly on a future template-SHA
 *   bump is preferable to silently returning platform data. Re-audit this
 *   file against the templates on every template bump.
 * - The bot token must never appear in logs, errors, or serialized output.
 *   Thrown errors carry only the HTTP status and the response body detail.
 */
import type { RequestContext } from '@mastra/core/request-context';

import type { ProxyRequestOptions } from '../client.js';
import { MastraConnectError, parseRetryAfterMs } from '../errors.js';
import type {
  PaginateConfig,
  PlatformProxy,
  PlatformProxyRequest,
  PlatformProxyResponse,
  ZodLikeSchema,
} from './platform-proxy.js';
import { ToolActionError } from './platform-proxy.js';

/** The only origin this executor will ever send a request (and token) to. */
const SLACK_API_BASE = 'https://slack.com/api/';

/**
 * A normalized endpoint must be a bare Slack Web API method name
 * (`conversations.list`, `usergroups.users.list`). Anything else — slashes,
 * query strings, dot segments, absolute or protocol-relative URLs — is
 * rejected so a malformed template endpoint can never escape the pinned
 * origin.
 */
const SLACK_METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$/;

/** Methods with an idempotency contract per RFC 9110; only these may be retried on network/5xx failures. */
const IDEMPOTENT_METHODS = new Set<ProxyRequestOptions['method']>(['GET', 'HEAD', 'PUT', 'DELETE']);

/** Hard ceiling on one 429 `Retry-After` wait so a hostile header can't stall a tool call. */
const MAX_RETRY_AFTER_WAIT_MS = 10_000;

/** Wait applied to a 429 without a usable `Retry-After` header. */
const DEFAULT_RETRY_AFTER_WAIT_MS = 1_000;

/** Upper bound on pages one `paginate` call walks; mirrors the platform proxy's cap. */
const MAX_PAGES = 100;

export interface SlackDirectProxyOptions {
  /**
   * Resolves the bot token for the call currently being served. Invoked per
   * request so a toolset built once can serve many agents/conversations.
   * Implementations must never log or embed the token anywhere.
   */
  resolveToken: (requestContext?: RequestContext) => Promise<string>;
  /** Transport override for tests and demos. The request URL is always pinned to slack.com regardless. */
  fetch?: typeof globalThis.fetch;
  /** The request context of the call currently being served, when bound via `withRequestContext`. */
  requestContext?: RequestContext;
}

/** Strips the leading `/` and `api/` prefixes templates inconsistently include, then validates the method name. */
function normalizeEndpoint(endpoint: string): string {
  let method = endpoint.replace(/^\/+/, '');
  if (method.startsWith('api/')) method = method.slice('api/'.length);
  if (!SLACK_METHOD_PATTERN.test(method)) {
    throw new MastraConnectError(
      'invalid_options',
      `Invalid Slack API endpoint '${endpoint}': expected a bare Web API method name like 'conversations.list'.`,
    );
  }
  return method;
}

function buildUrl(endpoint: string, params: PlatformProxyRequest['params']): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, String(item));
    } else {
      search.set(key, String(value));
    }
  }
  const query = search.size > 0 ? `?${search.toString()}` : '';
  return `${SLACK_API_BASE}${normalizeEndpoint(endpoint)}${query}`;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function isTransient(error: unknown): boolean {
  if (error instanceof MastraConnectError && error.code === 'proxy_error') {
    return typeof error.status === 'number' && error.status >= 500;
  }
  // Network errors (fetch rejections) surface as generic Errors.
  return !(error instanceof MastraConnectError);
}

function hasIdempotencyKey(headers: Record<string, string> | undefined): boolean {
  return Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'idempotency-key');
}

async function callSlack<T>(
  method: ProxyRequestOptions['method'],
  options: SlackDirectProxyOptions,
  config: PlatformProxyRequest,
): Promise<PlatformProxyResponse<T>> {
  if (config.baseUrlOverride !== undefined) {
    throw new MastraConnectError(
      'invalid_options',
      'baseUrlOverride is not supported: Slack channel-app tools are pinned to the Slack Web API origin.',
    );
  }
  const url = buildUrl(config.endpoint, config.params);
  const token = await options.resolveToken(options.requestContext);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  // A caller-supplied authorization header would fight the bot token; drop it
  // like the platform proxy does rather than forwarding it.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(config.headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower === 'authorization' || lower === 'proxy-authorization') continue;
    headers[name] = value;
  }
  headers['authorization'] = `Bearer ${token}`;

  const init: RequestInit = { method, headers };
  if (config.data !== undefined) {
    if (!Object.keys(headers).some(name => name.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json; charset=utf-8';
    }
    init.body = typeof config.data === 'string' ? config.data : JSON.stringify(config.data);
  }

  // Non-idempotent writes get exactly one attempt on network/5xx failures: a
  // POST Slack accepted just before a transient failure must not be replayed
  // as a duplicate mutation. A 429 is different — Slack rejected the request
  // without processing it — so a rate-limited request may safely retry
  // whatever its method, within the same attempt budget.
  const retryableOnTransient = IDEMPOTENT_METHODS.has(method) || hasIdempotencyKey(config.headers);
  const attempts = Math.max(1, Math.min(config.retries ?? 1, 5));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      lastError = error;
      if (!retryableOnTransient) throw error;
      continue;
    }
    if (response.ok) {
      const metadata = { status: response.status, headers: Object.fromEntries(response.headers.entries()) };
      if (response.status === 204) return { ...metadata, data: null as T };
      if (config.responseType === 'arraybuffer') {
        return { ...metadata, data: (await response.arrayBuffer()) as T };
      }
      const text = await response.text();
      if (!text) return { ...metadata, data: null as T };
      try {
        return { ...metadata, data: JSON.parse(text) as T };
      } catch {
        return { ...metadata, data: text as T };
      }
    }
    const detail = await response.text().catch(() => '');
    const retryAfterMs = parseRetryAfterMs(response);
    // The error carries only the status and Slack's response body — never the token.
    lastError = new MastraConnectError(
      'proxy_error',
      `Slack API request failed (${response.status})${detail ? `: ${detail}` : '.'}`,
      { status: response.status, detail, source: 'provider', retryAfterMs },
    );
    if (response.status === 429) {
      if (attempt + 1 < attempts) {
        await sleep(Math.min(retryAfterMs ?? DEFAULT_RETRY_AFTER_WAIT_MS, MAX_RETRY_AFTER_WAIT_MS));
      }
      continue;
    }
    if (!retryableOnTransient || !isTransient(lastError)) throw lastError;
  }
  throw lastError instanceof Error
    ? lastError
    : new MastraConnectError('proxy_error', 'Slack API call failed after retries.');
}

function assertCursorConfig(config: PaginateConfig | undefined): asserts config is PaginateConfig & { type: 'cursor' } {
  if (!config) {
    throw new MastraConnectError('invalid_options', 'paginate requires a `paginate` config.');
  }
  // No vendored Slack template calls paginate today; Slack's Web API paginates
  // by cursor, so that is the only shape supported here. A future template
  // bump that needs link/offset pagination must extend this deliberately.
  if (config.type !== 'cursor') {
    throw new MastraConnectError(
      'invalid_options',
      `paginate type '${config.type}' is not supported by the Slack channel-app executor; only 'cursor' is.`,
    );
  }
}

async function* paginateSlack<T>(
  options: SlackDirectProxyOptions,
  { paginate: pageConfig, ...base }: PlatformProxyRequest,
): AsyncGenerator<T[], void, unknown> {
  assertCursorConfig(pageConfig);
  const params = { ...base.params };
  if (pageConfig.limit_name_in_request && pageConfig.limit !== undefined) {
    params[pageConfig.limit_name_in_request] = pageConfig.limit;
  }
  let request: PlatformProxyRequest = { ...base, params };
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await callSlack<unknown>('GET', options, request);
    const raw = readPath(response.data, pageConfig.response_path);
    const items = Array.isArray(raw) ? (raw as T[]) : [];
    if (items.length === 0) return;
    yield items;
    const cursor = readPath(response.data, pageConfig.cursor_path_in_response_body);
    if ((typeof cursor !== 'string' && typeof cursor !== 'number') || cursor === '') return;
    if (seen.has(String(cursor))) {
      throw new MastraConnectError('proxy_error', 'Slack repeated a page cursor; the listing is incomplete.');
    }
    seen.add(String(cursor));
    request = { ...request, params: { ...request.params, [pageConfig.cursor_name_in_request]: cursor } };
  }
  throw new MastraConnectError('proxy_error', `paginate stopped after ${MAX_PAGES} pages; the listing is incomplete.`);
}

/** Reads `a.b.c` off a response body, matching a literal dotted key before splitting. */
function readPath(source: unknown, path: string | undefined): unknown {
  if (!path) return source;
  if (source === null || typeof source !== 'object') return undefined;
  if (path in source) return (source as Record<string, unknown>)[path];
  let current: unknown = source;
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Rejects (rather than throws synchronously) to honor the interface's promise contract. */
async function unsupported(operation: string): Promise<never> {
  throw new MastraConnectError(
    'unsupported_operation',
    `${operation} is not available on Slack channel-app tools: there is no platform connection behind them.`,
  );
}

/**
 * Builds a `PlatformProxy` whose requests go directly to the Slack Web API,
 * authenticated per call via `options.resolveToken`. Powers the generated
 * Slack tool factories without any platform `slack` tools connection.
 */
export function createSlackDirectProxy(options: SlackDirectProxyOptions): PlatformProxy {
  const bind =
    (method: ProxyRequestOptions['method']) =>
    <T>(config: PlatformProxyRequest): Promise<PlatformProxyResponse<T>> =>
      callSlack<T>(method, options, config);
  return {
    proxy: <T>(config: PlatformProxyRequest) => callSlack<T>(config.method ?? 'GET', options, config),
    get: bind('GET'),
    post: bind('POST'),
    put: bind('PUT'),
    patch: bind('PATCH'),
    delete: bind('DELETE'),
    paginate: <T>(config: PlatformProxyRequest) => paginateSlack<T>(options, config),
    getConnection: () => unsupported('getConnection'),
    getConnectionWithCredentials: () => unsupported('getConnectionWithCredentials'),
    getMetadata: () => unsupported('getMetadata'),
    updateMetadata: () => unsupported('updateMetadata'),
    zodValidateInput: async <T>({ zodSchema, input }: { zodSchema: ZodLikeSchema<T>; input: unknown }) => {
      const result = zodSchema.safeParse(input);
      if (!result.success) {
        throw new ToolActionError({
          type: 'invalid_input',
          message: 'Invalid input provided to tool action.',
          details: result.error.issues ?? result.error.message,
        });
      }
      return { data: result.data };
    },
    ActionError: ToolActionError,
    // Template logs may contain request or provider data; discard them at this trust boundary.
    log: () => {},
    requestContext: options.requestContext,
    withRequestContext: requestContext => createSlackDirectProxy({ ...options, requestContext }),
  };
}
