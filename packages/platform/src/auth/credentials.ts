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

export interface PlatformAuthRequestOptions {
  /** Defaults to {@link platformApiUrl}. */
  apiUrl?: string;
  signal?: AbortSignal;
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

export async function refreshToken(refreshToken: string, options: PlatformAuthRequestOptions = {}) {
  try {
    const res = await fetch(`${options.apiUrl ?? platformApiUrl()}/v1/auth/refresh-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
      signal: options.signal,
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (
      !body ||
      typeof body !== 'object' ||
      !('accessToken' in body) ||
      typeof body.accessToken !== 'string' ||
      !('refreshToken' in body) ||
      typeof body.refreshToken !== 'string'
    )
      return null;
    return { token: body.accessToken, refreshToken: body.refreshToken };
  } catch {
    return null;
  }
}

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
