import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A signed-in Mastra Platform user, as stored in `~/.mastra/credentials.json`. */
export interface Credentials {
  token: string;
  refreshToken?: string;
  user: {
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
  };
  organizationId: string;
  /** Organization picked with `mastra auth orgs switch`; falls back to `organizationId`. */
  currentOrgId?: string;
}

const DEFAULT_API_URL = 'https://platform.mastra.ai';

/** `MASTRA_PLATFORM_API_URL`, falling back to `https://platform.mastra.ai`. */
export function platformApiUrl(): string {
  return process.env.MASTRA_PLATFORM_API_URL || DEFAULT_API_URL;
}

// Resolved per call so the file follows the current home directory.
const credentialsDir = () => join(homedir(), '.mastra');
const credentialsFile = () => join(credentialsDir(), 'credentials.json');

export async function saveCredentials(creds: Credentials): Promise<void> {
  await mkdir(credentialsDir(), { recursive: true, mode: 0o700 });
  await writeFile(credentialsFile(), JSON.stringify(creds, null, 2), { mode: 0o600 });
  await chmod(credentialsDir(), 0o700).catch(() => {});
  await chmod(credentialsFile(), 0o600).catch(() => {});
}

export async function loadCredentials(): Promise<Credentials | null> {
  try {
    return JSON.parse(await readFile(credentialsFile(), 'utf-8')) as Credentials;
  } catch {
    return null;
  }
}

export async function clearCredentials(): Promise<void> {
  await unlink(credentialsFile()).catch(() => {});
}

export async function setCurrentOrgId(orgId: string): Promise<void> {
  const creds = await loadCredentials();
  if (!creds) throw new Error('Not logged in');
  creds.currentOrgId = orgId;
  await saveCredentials(creds);
}

export interface PlatformAuthRequestOptions {
  /** Defaults to {@link platformApiUrl}. */
  apiUrl?: string;
  signal?: AbortSignal;
  /** Persists refreshed credentials. Defaults to {@link saveCredentials} (`~/.mastra/credentials.json`). */
  save?: (creds: Credentials) => Promise<void>;
}

/** Whether the Platform still accepts `token`. Network failures count as invalid. */
export async function verifyToken(token: string, options: PlatformAuthRequestOptions = {}): Promise<boolean> {
  try {
    const res = await fetch(`${options.apiUrl ?? platformApiUrl()}/v1/auth/verify`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: options.signal,
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Exchanges the refresh token for a new access token, updates `creds` in place, and saves them.
 * Returns the new access token, or `null` when there is no refresh token or the Platform rejects it.
 */
export async function refreshCredentials(
  creds: Credentials,
  options: PlatformAuthRequestOptions = {},
): Promise<string | null> {
  if (!creds.refreshToken) return null;
  try {
    const res = await fetch(`${options.apiUrl ?? platformApiUrl()}/v1/auth/refresh-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: creds.refreshToken }),
      signal: options.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { accessToken: string; refreshToken: string };
    creds.token = data.accessToken;
    creds.refreshToken = data.refreshToken;
    await (options.save ?? saveCredentials)(creds);
    return data.accessToken;
  } catch {
    return null;
  }
}

/** A Platform auth request failed. `status` is the HTTP status. */
export class PlatformAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'PlatformAuthError';
  }
}

export interface PlatformOrganization {
  id: string;
  name: string;
  role: string | null;
  isCurrent: boolean;
}

/** Organizations the token's user belongs to. */
export async function listOrganizations(
  token: string,
  options: PlatformAuthRequestOptions = {},
): Promise<PlatformOrganization[]> {
  const res = await fetch(`${options.apiUrl ?? platformApiUrl()}/v1/auth/orgs`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: options.signal,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { detail?: string } | null;
    throw new PlatformAuthError(body?.detail ?? `Failed to fetch orgs: ${res.status}`, res.status);
  }
  return ((await res.json()) as { organizations: PlatformOrganization[] }).organizations;
}

/**
 * A `fetch` for `MastraPlatform` that keeps `creds` signed in: when the Platform answers 401, it
 * refreshes the access token once (sharing the refresh across concurrent requests), saves it, and
 * retries with the new token. Pass `creds.token` as the client's `accessToken`.
 */
export function refreshingFetch(
  creds: Credentials,
  options: PlatformAuthRequestOptions & { fetch?: typeof fetch } = {},
): typeof fetch {
  const base = options.fetch ?? fetch;
  let refreshing: Promise<string | null> | undefined;
  const withToken = (input: Request | string | URL, init: RequestInit | undefined, token: string) => {
    const request = new Request(input, init);
    request.headers.set('Authorization', `Bearer ${token}`);
    return request;
  };
  return async (input, init) => {
    const sent = creds.token;
    const retry = new Request(input, init).clone();
    const res = await base(withToken(input, init, sent));
    if (res.status !== 401 || !creds.refreshToken) return res;
    if (creds.token === sent) {
      refreshing ??= refreshCredentials(creds, {
        apiUrl: options.apiUrl,
        signal: options.signal,
        save: options.save,
      }).finally(() => {
        refreshing = undefined;
      });
      if (!(await refreshing)) return res;
    }
    return base(withToken(retry, undefined, creds.token));
  };
}
