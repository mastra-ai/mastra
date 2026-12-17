import createClient from 'openapi-fetch';

import type { paths } from '../platform-api.js';

export const MASTRA_PLATFORM_API_URL = process.env.MASTRA_PLATFORM_API_URL || 'https://platform.mastra.ai';
export const MASTRA_PROJECTS_URL = process.env.MASTRA_PROJECTS_URL || 'https://projects.mastra.ai';

/**
 * Derive the gateway URL from the platform URL when not explicitly set.
 * If the platform points at staging, the gateway defaults to staging too.
 */
function deriveGatewayUrl(): string {
  if (process.env.MASTRA_GATEWAY_URL) return process.env.MASTRA_GATEWAY_URL;
  if (MASTRA_PLATFORM_API_URL.includes('staging')) return 'https://gateway-api.staging.mastra.ai/v1';
  return 'https://gateway-api.mastra.ai/v1';
}

export const MASTRA_GATEWAY_URL = deriveGatewayUrl();

/**
 * Derive the studio URL from the platform URL when not explicitly set.
 * If the platform points at staging, the studio defaults to staging too.
 */
function deriveStudioUrl(): string {
  if (process.env.MASTRA_STUDIO_URL) return process.env.MASTRA_STUDIO_URL;
  if (MASTRA_PLATFORM_API_URL.includes('staging')) return 'https://studio.staging.mastra.ai';
  return 'https://studio.mastra.ai';
}

export const MASTRA_STUDIO_URL = deriveStudioUrl();

export const SESSION_EXPIRED_MESSAGE = 'Session expired. Run: mastra auth login';
export const API_TOKEN_REJECTED_MESSAGE =
  "MASTRA_API_TOKEN was rejected (401). Check that the token is valid and not revoked, or create a new one with `mastra auth tokens create <NAME>` where you're signed in, or in the dashboard.";

/** Whether `token` is the credential supplied through MASTRA_API_TOKEN. */
export function isEnvApiToken(token: string | null | undefined): boolean {
  const envToken = process.env.MASTRA_API_TOKEN;
  return !!envToken && token === envToken;
}

/** The message for a 401 returned for a request sent with `token`. */
export function unauthorizedMessage(token: string | null | undefined): string {
  return isEnvApiToken(token) ? API_TOKEN_REJECTED_MESSAGE : SESSION_EXPIRED_MESSAGE;
}

/**
 * Throw a standardized error for API failures.
 * - 401: rejected MASTRA_API_TOKEN, or an expired login session
 * - Other: Show the server's error detail or fall back to status code
 */
export function throwApiError(message: string, status: number, token: string, detail?: string): never {
  if (status === 401) {
    throw new Error(unauthorizedMessage(token));
  }
  if (detail) {
    throw new Error(detail);
  }
  throw new Error(`${message}: ${status}`);
}

/** Best-effort message from platform JSON error bodies (RFC 7807 `detail`, etc.). */
export function extractApiErrorDetail(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const o = error as Record<string, unknown>;

  let detail: string | undefined;
  if (typeof o.detail === 'string' && o.detail.trim()) detail = o.detail;
  else if (typeof o.message === 'string' && o.message.trim()) detail = o.message;
  else if (typeof o.error === 'string' && o.error.trim()) detail = o.error;

  // Validation errors (400) carry the useful part in errors[] — field name plus
  // message (e.g. the valid-options enum for a bad --region). Without this the
  // user only sees "The request body contains invalid fields".
  const fieldErrors = Array.isArray(o.errors)
    ? o.errors
        .map(e => {
          if (!e || typeof e !== 'object') return '';
          const fe = e as Record<string, unknown>;
          const field = typeof fe.field === 'string' ? fe.field : '';
          const message = typeof fe.message === 'string' ? fe.message : '';
          return [field, message].filter(Boolean).join(' — ');
        })
        .filter(Boolean)
        .join('; ')
    : '';

  if (detail && fieldErrors) return `${detail}: ${fieldErrors}`;
  return detail ?? (fieldErrors || undefined);
}

// Shared mutable token state — updated by refreshes so all callers see the latest.
let _currentToken: string | null = null;
let _currentOrgId: string | null = null;
let _refreshInFlight: Promise<string> | null = null;

/**
 * Set the current token/orgId used by authenticated fetch.
 * Call this after login or getToken().
 */
export function setCurrentAuth(token: string, orgId?: string) {
  _currentToken = token;
  if (orgId !== undefined) _currentOrgId = orgId;
}

/**
 * Get the current token, if one has been set.
 */
export function getCurrentToken(): string | null {
  return _currentToken;
}

/**
 * A fetch wrapper that auto-refreshes the token on 401 and retries once.
 * Used by both createApiClient (openapi-fetch) and raw fetch calls.
 */
async function authenticatedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  // openapi-fetch passes a single Request object (no init). If the first
  // fetch() returns 401 we need to retry, but the original Request's body
  // will already be consumed. Clone it up front so the retry can use the clone.
  const clonedRequest = input instanceof Request ? input.clone() : null;

  // `init.headers` replaces the Request's headers, as fetch() does.
  const authHeader = init?.headers
    ? new Headers(init.headers).get('Authorization')
    : input instanceof Request
      ? input.headers.get('Authorization')
      : null;
  const requestToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  // Prime _currentToken from the request headers so the 401-retry path works
  // even when callers use platformFetch() directly instead of createApiClient().
  if (!_currentToken && requestToken) {
    _currentToken = requestToken;
  }

  const response = await fetch(input, init);

  if (response.status === 403 && !isEnvApiToken(requestToken) && (await needsSignInAgain(response))) {
    const token = await signInAgainOnce();
    return token ? retryWith(token, input, init, clonedRequest) : response;
  }

  // A rejected MASTRA_API_TOKEN has no login session to refresh.
  if (response.status !== 401 || !_currentToken || isEnvApiToken(requestToken)) {
    return response;
  }

  // Avoid multiple concurrent refreshes
  if (!_refreshInFlight) {
    _refreshInFlight = (async () => {
      try {
        // Dynamic import to avoid circular dependency
        const { tryRefreshToken, loadCredentials } = await import('./credentials.js');
        const creds = await loadCredentials();
        if (!creds) throw new Error('No credentials');

        const newToken = await tryRefreshToken(creds);
        if (!newToken) throw new Error('Refresh failed');

        _currentToken = newToken;
        return newToken;
      } finally {
        _refreshInFlight = null;
      }
    })();
  }

  let newToken: string;
  try {
    newToken = await _refreshInFlight;
  } catch {
    // Refresh failed — return the original 401 response
    return response;
  }

  return retryWith(newToken, input, init, clonedRequest);
}

/**
 * The platform's answer when an admin action needs a sign-in newer than the org's window. A
 * token refresh doesn't renew that sign-in, so only a browser sign-in clears it.
 */
const CONFIRMATION_REQUIRED = 'confirmation_required';

async function needsSignInAgain(response: Response): Promise<boolean> {
  const body = (await response
    .clone()
    .json()
    .catch(() => undefined)) as { code?: unknown } | undefined;
  return body?.code === CONFIRMATION_REQUIRED;
}

let _signInInFlight: Promise<string | undefined> | null = null;

/**
 * Opens the browser sign-in once for concurrent callers. Undefined where it can't run, so the
 * caller keeps the platform's 403, which says what to do.
 */
function signInAgainOnce(): Promise<string | undefined> {
  if (process.env.MASTRA_API_TOKEN) return Promise.resolve(undefined);
  _signInInFlight ??= (async () => {
    try {
      const { login, isInteractive } = await import('./credentials.js');
      if (!isInteractive()) return undefined;
      const creds = await login();
      _currentToken = creds.token;
      return creds.token;
    } catch {
      return undefined;
    } finally {
      _signInInFlight = null;
    }
  })();
  return _signInInFlight;
}

function retryWith(
  token: string,
  input: string | URL | Request,
  init: RequestInit | undefined,
  clonedRequest: Request | null,
): Promise<Response> {
  if (clonedRequest) {
    // Rebuild from the clone so headers + body are intact.
    const retryHeaders = new Headers(clonedRequest.headers);
    retryHeaders.set('Authorization', `Bearer ${token}`);
    return fetch(new Request(clonedRequest, { headers: retryHeaders }));
  }

  const retryHeaders = new Headers(init?.headers);
  retryHeaders.set('Authorization', `Bearer ${token}`);
  return fetch(input, { ...init, headers: retryHeaders });
}

/**
 * Create a typed API client with Bearer token + org ID headers.
 * Uses authenticatedFetch for automatic 401 retry.
 */
export function createApiClient(token: string, orgId?: string) {
  setCurrentAuth(token, orgId);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (orgId) {
    headers['x-organization-id'] = orgId;
  }

  return createClient<paths>({
    baseUrl: MASTRA_PLATFORM_API_URL,
    headers,
    fetch: authenticatedFetch,
  });
}

/**
 * Build auth headers for raw fetch calls (zip upload, SSE streaming, tokens).
 */
export function authHeaders(token: string, orgId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (orgId) {
    headers['x-organization-id'] = orgId;
  }
  return headers;
}

/**
 * Make an authenticated fetch call that auto-refreshes on 401.
 * Use this instead of raw fetch() for platform API calls.
 */
export function platformFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return authenticatedFetch(input, init);
}
