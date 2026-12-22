/**
 * The org's move from the legacy GitHub App to the GitHub app on Mastra
 * Connect, and each user's own GitHub identity once it has moved.
 */

import { runHeadlessAuth } from '../../factory/services/platformConnect';
import type { PlatformConnectSession, PlatformProviderConnection } from '../../factory/services/platformConnect';

export interface GithubSwitchMissing {
  /** The app has no active connection at all. */
  app: boolean;
  /** Accounts the org's repositories come from that the app isn't installed on. */
  accounts: Array<{ accountLogin: string }>;
  /** Repositories linked to a project that the app's installation can't reach. */
  repositories: Array<{ slug: string; githubRepositoryId: string; accountLogin: string }>;
  /** App connections whose installation could not be read. */
  unreadable: Array<{ connectionId: string; message: string }>;
}

export interface GithubSwitchConnection {
  id: string;
  status: PlatformProviderConnection['status'];
  accountLogin: string | null;
}

export interface GithubSwitchStatus {
  mode: 'legacy' | 'connect';
  switchedAt: number | null;
  connections: GithubSwitchConnection[];
  /** The org's active app connections, made through Mastra Connect elsewhere, that Factory can use as they are. */
  available: GithubSwitchConnection[];
  /** What the switch still needs. Absent once the org has switched. */
  plan?: {
    ready: boolean;
    missing: GithubSwitchMissing;
    /** Whether the switch moves anything the org has on the legacy app, listed in status or not. */
    moving?: boolean;
  };
}

export interface OwnGithub {
  connection: { id: string; status: PlatformProviderConnection['status']; accountLabel: string | null } | null;
  /** Set when the connection couldn't be looked up; `connection` is then unknown, not missing. */
  connectionError?: string;
  pat: { configured: boolean; login: string | null };
}

export class GithubAppsRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly body: unknown,
  ) {
    super(message);
    this.name = 'GithubAppsRequestError';
  }
}

async function request<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    credentials: 'include',
    ...init,
    headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  const body: unknown = await res.json().catch(() => undefined);
  if (!res.ok) {
    const { error, message } = (body ?? {}) as { error?: string; message?: string };
    throw new GithubAppsRequestError(message ?? error ?? `Request failed (${res.status})`, res.status, error, body);
  }
  return body as T;
}

/** The org's switch status, or `null` for users who may not switch it (not an org admin, auth off). */
export async function fetchGithubSwitchStatus(baseUrl: string): Promise<GithubSwitchStatus | null> {
  try {
    return await request<GithubSwitchStatus>(baseUrl, '/web/integrations/platform/github/switch');
  } catch (error) {
    if (error instanceof GithubAppsRequestError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
}

/** Switches the org to the GitHub app. A refusal throws with the server's reason in `body`. */
export async function switchGithubApps(baseUrl: string): Promise<{ switched: boolean; mode: 'connect' }> {
  try {
    return await request(baseUrl, '/web/integrations/platform/github/switch', { method: 'POST' });
  } catch (error) {
    const message = error instanceof GithubAppsRequestError ? switchRefusal(error) : undefined;
    if (!message || !(error instanceof GithubAppsRequestError)) throw error;
    throw new GithubAppsRequestError(message, error.status, error.code, error.body);
  }
}

/** A switch refusal in words; its responses carry a code and details, not a message. */
function switchRefusal(error: GithubAppsRequestError): string | undefined {
  if (error.code === 'switch_preconditions_failed') {
    return "The GitHub app doesn't reach every linked repository yet. Check what's still missing.";
  }
  if (error.code === 'installation_conflict') {
    const { conflicts } = (error.body ?? {}) as {
      conflicts?: Array<{ kind: string; repositorySlug?: string; factoryProjectId?: string }>;
    };
    const named = (conflicts ?? []).map(conflict =>
      conflict.kind === 'repository' && conflict.repositorySlug
        ? conflict.repositorySlug
        : `project ${conflict.factoryProjectId ?? 'connection'}`,
    );
    return named.length > 0
      ? `These are already linked on the GitHub app: ${named.join(', ')}.`
      : 'Some repositories are already linked on the GitHub app.';
  }
  return undefined;
}

/** Uses one of the org's existing app connections in Factory, instead of installing the app again. */
export function linkExistingGithubConnection(baseUrl: string, connectionId: string): Promise<{ linked: true }> {
  return request(baseUrl, '/web/integrations/platform/github/switch/connections', {
    method: 'POST',
    body: JSON.stringify({ connectionId }),
  });
}

export function fetchOwnGithub(baseUrl: string): Promise<OwnGithub> {
  return request<OwnGithub>(baseUrl, '/web/github/user-connection');
}

/** Connects the signed-in user's own GitHub account, through the GitHub app's OAuth. */
export async function connectOwnGithub(baseUrl: string): Promise<void> {
  const session = await request<PlatformConnectSession>(baseUrl, '/web/github/user-connection/connect-session', {
    method: 'POST',
  });
  await runHeadlessAuth({ session });
}

export function saveOwnGithubPat(baseUrl: string, token: string): Promise<OwnGithub['pat']> {
  return request(baseUrl, '/web/github/user-pat', { method: 'POST', body: JSON.stringify({ token }) });
}

export function deleteOwnGithubPat(baseUrl: string): Promise<OwnGithub['pat']> {
  return request(baseUrl, '/web/github/user-pat', { method: 'DELETE' });
}
