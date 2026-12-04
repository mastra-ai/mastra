/**
 * xAI OAuth flow (Grok)
 *
 * Ported from pi-mono's xAI OAuth implementation:
 * https://github.com/badlogic/pi-mono/blob/main/packages/ai/src/utils/oauth/xai.ts
 *
 * xAI uses a standard RFC 8628 device authorization grant, so the flow needs
 * no inbound connection to the server. The primitives are split into
 * `startXAIDeviceLogin()` / `pollXAIDeviceLogin()` so web routes can persist
 * the JSON-serializable pending state between HTTP requests; the blocking
 * `loginXAI()` wraps them for TUI use.
 */

import { createDeviceCodePollState, pollDeviceCodeUntilComplete, stepDeviceCodePoll } from '../device-code.js';
import type { DeviceCodePollOutcome, DeviceCodePollState } from '../device-code.js';
import type { OAuthCredentials, OAuthLoginCallbacks, OAuthProviderInterface } from '../types.js';

const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const DEVICE_CODE_URL = 'https://auth.x.ai/oauth2/device/code';
const TOKEN_URL = 'https://auth.x.ai/oauth2/token';
const SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const DEFAULT_TOKEN_EXPIRES_IN_SECONDS = 3600;
const REQUEST_TIMEOUT_MS = 30_000;
// Refresh 5 minutes before actual expiry (same skew as Anthropic).
const REFRESH_SKEW_MS = 5 * 60 * 1000;

async function postForm(url: string, params: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });
}

/** The verification URI is opened by the user; only accept https URLs. */
function validateVerificationUri(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('xAI device authorization returned an invalid verification_uri');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('xAI device authorization returned a non-https verification_uri');
  }
  return parsed.toString();
}

function credentialsFromTokenResponse(
  data: unknown,
  previousRefreshToken?: string,
  previousIdToken?: string,
): OAuthCredentials {
  const record = (data ?? {}) as Record<string, unknown>;
  const access = record.access_token;
  if (typeof access !== 'string' || access.length === 0) {
    throw new Error('xAI token response missing access_token');
  }

  // xAI may not rotate the refresh token on refresh; keep the previous one.
  const refresh =
    typeof record.refresh_token === 'string' && record.refresh_token.length > 0
      ? record.refresh_token
      : previousRefreshToken;
  if (!refresh) {
    throw new Error('xAI token response missing refresh_token');
  }

  const expiresIn =
    typeof record.expires_in === 'number' && record.expires_in > 0
      ? record.expires_in
      : DEFAULT_TOKEN_EXPIRES_IN_SECONDS;

  return {
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - REFRESH_SKEW_MS,
    // Kept so the account label can resolve the email claim later; xAI's
    // refresh responses re-issue it, and the previous one is carried forward
    // when they don't.
    idToken: typeof record.id_token === 'string' && record.id_token.length > 0 ? record.id_token : previousIdToken,
  };
}

/**
 * Serializable pending state for an xAI device-code login. Safe to persist
 * (e.g. a `pending jsonb` column) so polling can span HTTP requests.
 */
export interface XAIDeviceLoginPending {
  deviceCode: string;
  userCode: string;
  /** Verification URL for the user to open (https-only, validated). */
  url: string;
  instructions: string;
  /** RFC 8628 poll-loop state (interval growth, deadline, slow_down count). */
  state: DeviceCodePollState;
}

export type XAIDevicePollResult =
  | { status: 'complete'; credentials: OAuthCredentials }
  | { status: 'pending'; nextPollMs: number; pending: XAIDeviceLoginPending }
  | { status: 'failed'; error: string };

/**
 * Start an xAI device-code login: request a user code and return the
 * serializable pending state for subsequent polls.
 */
export async function startXAIDeviceLogin(options?: { signal?: AbortSignal }): Promise<XAIDeviceLoginPending> {
  const response = await postForm(DEVICE_CODE_URL, { client_id: CLIENT_ID, scope: SCOPE }, options?.signal);

  if (!response.ok) {
    throw new Error(`Failed to initiate xAI device authorization: ${response.status}`);
  }

  const data = (await response.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    interval?: number;
    expires_in?: number;
  };

  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error('xAI device authorization response missing required fields');
  }

  const url = validateVerificationUri(data.verification_uri_complete ?? data.verification_uri);

  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    url,
    instructions: `Enter code: ${data.user_code}`,
    state: createDeviceCodePollState({
      intervalSeconds: data.interval,
      expiresInSeconds: typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 600,
    }),
  };
}

async function pollXAITokenOnce(
  pending: XAIDeviceLoginPending,
  signal?: AbortSignal,
): Promise<DeviceCodePollOutcome<OAuthCredentials>> {
  const response = await postForm(
    TOKEN_URL,
    {
      grant_type: DEVICE_CODE_GRANT_TYPE,
      device_code: pending.deviceCode,
      client_id: CLIENT_ID,
    },
    signal,
  );

  if (response.ok) {
    const data = (await response.json()) as unknown;
    try {
      return { status: 'complete', result: credentialsFromTokenResponse(data) };
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }

  const text = await response.text().catch(() => '');
  let body: { error?: string; interval?: number } = {};
  try {
    body = JSON.parse(text) as { error?: string; interval?: number };
  } catch {
    // Non-JSON upstream bodies are intentionally omitted from user-visible errors.
  }

  switch (body.error) {
    case 'authorization_pending':
      return { status: 'pending', intervalSeconds: body.interval };
    case 'slow_down':
      return { status: 'slow_down', intervalSeconds: body.interval };
    case 'access_denied':
    case 'authorization_denied':
      return { status: 'failed', error: 'xAI authorization was denied' };
    case 'expired_token':
      return { status: 'failed', error: 'xAI device code expired before authorization completed' };
    default:
      // Status only: `body.error` is untrusted upstream text (RFC 6749 does not
      // constrain it), so echoing it would render provider-controlled content
      // in the TUI. The known flow codes above are handled explicitly.
      return {
        status: 'failed',
        error: `xAI device authorization failed: ${response.status}`,
      };
  }
}

/**
 * Perform exactly one upstream poll for a pending xAI device login.
 * Returns the updated pending state so callers (e.g. web routes) can persist
 * slow_down interval growth between polls. Never throws for flow-level
 * conditions.
 */
export async function pollXAIDeviceLogin(
  pending: XAIDeviceLoginPending,
  options?: { signal?: AbortSignal },
): Promise<XAIDevicePollResult> {
  const step = await stepDeviceCodePoll(pending.state, () => pollXAITokenOnce(pending, options?.signal));

  switch (step.status) {
    case 'complete':
      return { status: 'complete', credentials: step.result };
    case 'failed':
      return { status: 'failed', error: step.error };
    case 'pending':
    case 'slow_down':
      return {
        status: 'pending',
        nextPollMs: step.nextPollMs,
        pending: { ...pending, state: step.state },
      };
  }
}

/**
 * Login with xAI OAuth (device-code flow), blocking until authorized.
 */
export async function loginXAI(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const pending = await startXAIDeviceLogin({ signal: callbacks.signal });

  callbacks.onAuth({ url: pending.url, instructions: pending.instructions, userCode: pending.userCode });
  callbacks.onProgress?.('Waiting for xAI device authorization...');

  return pollDeviceCodeUntilComplete({
    state: pending.state,
    pollOnce: () => pollXAITokenOnce(pending, callbacks.signal),
    signal: callbacks.signal,
  });
}

/**
 * Refresh xAI OAuth token
 */
export async function refreshXAIToken(
  refreshToken: string,
  signal?: AbortSignal,
  previousIdToken?: string,
): Promise<OAuthCredentials> {
  const response = await postForm(
    TOKEN_URL,
    {
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: refreshToken,
    },
    signal,
  );

  if (!response.ok) {
    throw new Error(`xAI token refresh failed: ${response.status}`);
  }

  return credentialsFromTokenResponse((await response.json()) as unknown, refreshToken, previousIdToken);
}

/** Decode the email claim out of an id_token JWT payload (no verification). */
function emailFromIdToken(idToken: string | undefined): string | undefined {
  if (typeof idToken !== 'string') return undefined;
  const parts = idToken.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const padded = (parts[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { email?: unknown };
    return typeof json.email === 'string' && json.email.length > 0 ? json.email : undefined;
  } catch {
    return undefined;
  }
}

export const xaiOAuthProvider: OAuthProviderInterface = {
  id: 'xai',
  name: 'xAI (Grok)',

  async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
    return loginXAI(callbacks);
  },

  async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
    return refreshXAIToken(credentials.refresh, undefined, credentials.idToken as string | undefined);
  },

  getApiKey(credentials: OAuthCredentials): string {
    return credentials.access;
  },

  getAccountLabel(credentials: OAuthCredentials): Promise<string | undefined> {
    return Promise.resolve(emailFromIdToken(credentials.idToken as string | undefined));
  },

  getAccountOwner(credentials: OAuthCredentials): string | undefined {
    return emailFromIdToken(credentials.idToken as string | undefined);
  },

  /**
   * The account's email, read from the id token — one subscription per email,
   * so this distinguishes two xAI accounts from a re-authorization of one.
   */
  getAccountIdentity(credentials: OAuthCredentials): string | undefined {
    return emailFromIdToken(credentials.idToken as string | undefined);
  },
};
