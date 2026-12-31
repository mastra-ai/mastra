import { addAbortListener } from 'node:events';

/** A Platform access token, or a function that returns a fresh one for each request. */
export type PlatformAccessToken = string | (() => string | Promise<string>);

export interface PlatformClientOptions {
  /** A token, or a function called before every request so long-lived sandboxes never hold an expired one. */
  accessToken?: PlatformAccessToken;
  projectId?: string;
  actingUserId?: string;
  /**
   * Advisory correlation id for the factory session driving this client.
   * Sent as `x-mastra-session-id` on every proxy request so proxy-side logs
   * can be joined back to the calling session without a multi-store hand-join
   * (`threadId → sessionId → sandboxId → providerResourceId`). Never used for
   * authorization — the Bearer token remains the only credential.
   */
  sessionId?: string;
  /**
   * Advisory correlation id for the factory thread, sent as
   * `x-mastra-thread-id` when present. See {@link PlatformClientOptions.sessionId}.
   */
  threadId?: string;
  fetch?: typeof fetch;
}

export interface PlatformRequestOptions extends RequestInit {
  query?: Record<string, string | number | boolean | undefined>;
}

/** Every Platform sandbox runs on E2B; sandbox, template, and bucket routes live under this prefix. */
const PROVIDER_PATH = '/e2b';

const DEFAULT_PROXY_URL = 'https://workspaces.mastra.ai';
const REGIONAL_PROXY_URLS: Record<'us' | 'eu', string> = {
  us: 'https://workspaces.us.mastra.ai',
  eu: 'https://workspaces.eu.mastra.ai',
};

/**
 * Resolves the workspace proxy URL, preferring an explicit
 * `MASTRA_WORKSPACE_PROXY_URL` override, then a regional replica selected by
 * `MASTRA_PLATFORM_REGION` (case-insensitive `us` or `eu`), then the global
 * default. Unknown region values fall through to the global default.
 */
function resolveProxyUrl(): string {
  const override = process.env.MASTRA_WORKSPACE_PROXY_URL?.trim();
  if (override) return override;
  const region = process.env.MASTRA_PLATFORM_REGION?.trim().toLowerCase();
  if (region === 'us' || region === 'eu') return REGIONAL_PROXY_URLS[region];
  return DEFAULT_PROXY_URL;
}

/**
 * Default per-request timeout for calls to the workspace proxy. Applied only
 * when the caller doesn't already pass an `AbortSignal`. Long-running routes
 * (e.g. `POST /sandbox/:id/exec`) pass their own longer signal.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export function requireOption<T>(value: T | undefined, name: string): T {
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function resolvePlatformOptions(options: PlatformClientOptions) {
  return {
    accessToken: requireOption(
      options.accessToken ??
        (process.env.MASTRA_PLATFORM_ACCESS_TOKEN?.trim() || process.env.MASTRA_PLATFORM_SECRET_KEY?.trim()),
      'accessToken',
    ),
    projectId: requireOption(options.projectId ?? process.env.MASTRA_PROJECT_ID, 'projectId'),
    actingUserId: options.actingUserId?.trim() || undefined,
    proxyUrl: resolveProxyUrl().replace(/\/$/, ''),
    sessionId: options.sessionId,
    threadId: options.threadId,
    fetch: options.fetch ?? fetch,
  };
}

/**
 * Structured error shape returned by the workspace proxy. All routes emit
 * `{ error: { message, type } }` on failure — see servers/workspace-proxy in
 * the Platform repo. Kept as a wire-level type so callers can switch on
 * `error.code` without re-parsing `error.body`.
 */
export interface PlatformProxyError {
  message: string;
  /** Machine-readable error kind, e.g. `not_found`, `invalid_request`, `authentication_error`. */
  type: string;
}

function parseProxyError(body: string): PlatformProxyError | undefined {
  if (!body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const err = (parsed as { error?: unknown }).error;
  if (typeof err !== 'object' || err === null) return undefined;
  const { message, type } = err as { message?: unknown; type?: unknown };
  if (typeof message !== 'string' || typeof type !== 'string') return undefined;
  return { message, type };
}

export class PlatformApiError extends Error {
  readonly status: number;
  readonly body: string;
  /** Machine-readable proxy error kind (e.g. `not_found`), when the response body matches `{ error: { message, type } }`. */
  readonly code: string | undefined;
  /** Human-readable proxy error message, when the response body matches `{ error: { message, type } }`. */
  readonly proxyMessage: string | undefined;
  /** Delay the proxy asked for via `Retry-After` (delta-seconds form), in milliseconds. */
  readonly retryAfterMs: number | undefined;

  constructor(status: number, body: string, headers?: Headers) {
    const parsed = parseProxyError(body);
    const summary = parsed ? `${parsed.type}: ${parsed.message}` : body;
    super(`Platform proxy request failed with ${status}${summary ? `: ${summary}` : ''}`);
    this.name = 'PlatformApiError';
    this.status = status;
    this.body = body;
    this.code = parsed?.type;
    this.proxyMessage = parsed?.message;
    // Only delta-seconds (RFC 9110); HTTP-dates and malformed values fall back to the caller's default.
    const retryAfter = headers?.get('retry-after')?.trim();
    const retryAfterMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : NaN;
    this.retryAfterMs = Number.isSafeInteger(retryAfterMs) ? retryAfterMs : undefined;
  }
}

export class PlatformClient {
  readonly accessToken: PlatformAccessToken;
  readonly projectId: string;
  readonly actingUserId: string | undefined;
  readonly proxyUrl: string;
  /** Advisory session correlation id — see {@link PlatformClientOptions.sessionId}. */
  readonly sessionId: string | undefined;
  /** Advisory thread correlation id — see {@link PlatformClientOptions.threadId}. */
  readonly threadId: string | undefined;
  readonly fetch: typeof fetch;

  constructor(options: PlatformClientOptions) {
    const resolved = resolvePlatformOptions(options);
    this.accessToken = resolved.accessToken;
    this.projectId = resolved.projectId;
    this.actingUserId = resolved.actingUserId;
    this.proxyUrl = resolved.proxyUrl;
    this.sessionId = resolved.sessionId;
    this.threadId = resolved.threadId;
    this.fetch = resolved.fetch;
  }

  async request(path: string, options: PlatformRequestOptions = {}): Promise<Response> {
    return this.requestAtPath(PROVIDER_PATH, path, options);
  }

  /** Calls a project route outside the sandbox provider prefix, e.g. `/browsers`. */
  async requestProject(path: string, options: PlatformRequestOptions = {}): Promise<Response> {
    return this.requestAtPath('', path, options);
  }

  private async requestAtPath(providerPath: string, path: string, options: PlatformRequestOptions): Promise<Response> {
    const url = new URL(`${this.proxyUrl}/v1${providerPath}/projects/${encodeURIComponent(this.projectId)}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    // Long-running routes (exec) supply their own signal instead of the default timeout.
    const signal = options.signal ?? AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS);
    signal.throwIfAborted();

    const headers = new Headers(options.headers);
    const getToken = this.accessToken;
    let token = getToken;
    if (typeof getToken === 'function') {
      let listener: ReturnType<typeof addAbortListener> | undefined;
      const aborted = new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      });
      try {
        token = await Promise.race([aborted, new Promise<string>(resolve => resolve(getToken.call(this)))]);
      } finally {
        listener?.[Symbol.dispose]();
      }
      signal.throwIfAborted();
    }
    headers.set('authorization', `Bearer ${token}`);
    if (this.actingUserId) headers.set('x-acting-user-id', this.actingUserId);
    // Advisory correlation headers — the proxy folds them into its log lines
    // so proxy-side events can be joined back to the calling factory session
    // without a cross-store hand-join. Unknown headers are passthrough for
    // older proxies; these are never used for authorization.
    if (this.sessionId) headers.set('x-mastra-session-id', this.sessionId);
    if (this.threadId) headers.set('x-mastra-thread-id', this.threadId);

    // Strip our helper-only field so the underlying fetch sees a valid RequestInit.
    const { query: _query, ...fetchOptions } = options;
    const response = await this.fetch(url, { ...fetchOptions, headers, signal });
    if (!response.ok) {
      throw new PlatformApiError(response.status, await response.text(), response.headers);
    }
    return response;
  }
}
