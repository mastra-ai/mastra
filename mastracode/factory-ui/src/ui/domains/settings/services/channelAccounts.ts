/**
 * Browser-side helpers for the caller's linked channel accounts (Settings ›
 * Connections). A link binds a platform sender identity
 * (e.g. a Slack user in a workspace) to the signed-in Mastra user so channel
 * runs resolve their model credentials.
 */

import type { ChatPlatform } from '@internal/factory-contract';

export interface ConnectedChannelAccount {
  platform: string;
  externalTeamId: string;
  externalUserId: string;
  /** Display names captured at link time (OIDC profile claims); ids fall back. */
  externalTeamName?: string;
  externalUserName?: string;
  /** Which Factory project this link's channel runs route to (unset = not picked yet). */
  defaultFactoryProjectId?: string;
  linkedAt: string;
}

async function parseError(res: Response): Promise<Error> {
  let message = `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { error?: string; message?: string };
    if (body.message) message = body.message;
    else if (body.error) message = body.error;
  } catch {
    /* ignore non-JSON */
  }
  return new Error(message);
}

export interface ChannelAccountsPayload {
  /** The chat platform this Factory runs on. */
  platform: ChatPlatform;
  accounts: ConnectedChannelAccount[];
  /** Whether the server has the platform's sign-in flow configured. */
  canConnect: boolean;
  /**
   * Machine-readable reason the server reports for an empty payload. Modern
   * factories serve `'not_registered'` from a stub when no chat integration
   * is registered at all — a definite state the UI can explain precisely.
   */
  reason?: 'not_registered';
  /**
   * The path answered with a 404 or non-JSON (the SPA's own `index.html`) —
   * an older server with no channel route and no stub. The UI can only say
   * chat isn't available here, without knowing exactly why. That is a
   * configuration state to explain, not a request failure to raise.
   */
  unavailable: boolean;
}

/** List the caller's own linked channel accounts. */
export async function listChannelAccounts(baseUrl: string): Promise<ChannelAccountsPayload> {
  const res = await fetch(`${baseUrl}/web/channel-accounts`, {
    headers: { Accept: 'application/json' },
    credentials: 'include',
  });
  const unavailable = { platform: 'slack' as const, accounts: [], canConnect: false, unavailable: true };
  if (res.status === 404) return unavailable;
  if (!res.ok) throw await parseError(res);
  // The SPA fallback returns 200 with HTML, so the content type is the only
  // signal that no channel route handled this.
  if (!res.headers.get('content-type')?.includes('application/json')) return unavailable;
  // Servers older than Discord support don't name the platform.
  const {
    platform = 'slack',
    accounts,
    canConnect,
    reason,
  } = (await res.json()) as {
    platform?: ChatPlatform;
    accounts: ConnectedChannelAccount[];
    canConnect?: boolean;
    reason?: string;
  };
  return {
    platform,
    accounts,
    canConnect: canConnect === true,
    unavailable: false,
    ...(reason === 'not_registered' ? { reason } : {}),
  };
}

/**
 * The platform's sign-in entry point. A full-page navigation (not fetch):
 * the route replies with a redirect chain out to the platform's consent screen.
 */
export function connectChatUrl(baseUrl: string, platform: ChatPlatform, factoryProjectId?: string): string {
  const query = factoryProjectId ? `?factoryId=${encodeURIComponent(factoryProjectId)}` : '';
  return `${baseUrl}/connect/${platform}/oidc/start${query}`;
}

/**
 * Point one of the caller's own links at a Factory project (or clear it with
 * `null`). Channel runs from that sender route to this factory.
 */
export async function setDefaultFactoryAccount(
  baseUrl: string,
  key: Pick<ConnectedChannelAccount, 'platform' | 'externalTeamId' | 'externalUserId'>,
  factoryProjectId: string | null,
): Promise<boolean> {
  const res = await fetch(`${baseUrl}/web/channel-accounts/default-factory`, {
    method: 'PATCH',
    headers: { Accept: 'application/json', 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ ...key, factoryProjectId }),
  });
  if (!res.ok) throw await parseError(res);
  const { updated } = (await res.json()) as { updated: boolean };
  return updated;
}

/** Sever one of the caller's own links, addressed by its platform sender key. */
export async function disconnectChannelAccount(
  baseUrl: string,
  key: Pick<ConnectedChannelAccount, 'platform' | 'externalTeamId' | 'externalUserId'>,
): Promise<boolean> {
  const res = await fetch(`${baseUrl}/web/channel-accounts`, {
    method: 'DELETE',
    headers: { Accept: 'application/json', 'content-type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(key),
  });
  if (!res.ok) throw await parseError(res);
  const { deleted } = (await res.json()) as { deleted: boolean };
  return deleted;
}
