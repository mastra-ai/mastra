/**
 * Browser-side helpers for factory user sessions — the conversations listed in
 * the sidebar. Listing is per Factory; creation goes through a repository link,
 * which resolves its source-control provider; individual-session routes resolve
 * the provider from the durable session row.
 */
export {
  DraftSessionCreateError,
  isSessionNotFound,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/sessionErrors';
import { postSourceControlRepositoryOp, readJsonOrThrow } from './http';

import type { FactoryUserSession } from '@internal/factory-contract';

export type { FactoryUserSession, FactoryUserSessionOwner, SessionOwnershipLock } from '@internal/factory-contract';

type FactoryUserSessionPayload = Omit<FactoryUserSession, 'title'> & { title?: string | null };

function normalizeUserSession({ title, ...session }: FactoryUserSessionPayload): FactoryUserSession {
  return { ...session, title: title ?? undefined };
}

/** Every session of the Factory the viewer can see, across all of its repositories and providers. */
export async function listUserSessions(
  baseUrl: string,
  factoryId: string,
  signal?: AbortSignal,
): Promise<FactoryUserSession[]> {
  const res = await fetch(`${baseUrl}/web/factory/projects/${encodeURIComponent(factoryId)}/sessions`, {
    headers: { Accept: 'application/json' },
    credentials: 'include',
    signal,
  });
  const body = await readJsonOrThrow<{ sessions: FactoryUserSessionPayload[] }>(res, 'Failed to list sessions');
  return body.sessions.map(normalizeUserSession);
}

export type CreateUserSessionOptions = (
  | { branch: string; baseBranch?: string; sessionId?: string; title?: never }
  | { sessionId: string; title: string; branch?: never; baseBranch?: never }
) & {
  /** Defaults to `org`. A session someone opens for themselves with New session is created `private`. */
  visibility?: 'private' | 'org';
};

export async function createUserSession(
  baseUrl: string,
  projectRepositoryId: string,
  options: CreateUserSessionOptions,
): Promise<FactoryUserSession> {
  const result = await postSourceControlRepositoryOp<{ session: FactoryUserSessionPayload }>(
    baseUrl,
    projectRepositoryId,
    'sessions',
    options,
  );
  return normalizeUserSession(result.session);
}

export async function getUserSession(baseUrl: string, sessionId: string): Promise<FactoryUserSession> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}`, {
    headers: { Accept: 'application/json' },
    credentials: 'include',
  });
  const body = await readJsonOrThrow<{ session: FactoryUserSessionPayload }>(res, 'Failed to load session');
  return normalizeUserSession(body.session);
}

export async function deleteUserSession(baseUrl: string, sessionId: string): Promise<void> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!res.ok && res.status !== 404) throw new Error(`Failed to delete session (${res.status})`);
}

/** Destroy the session's sandbox (stopping any active run) so the next message boots a fresh one. */
export async function recreateSessionSandbox(
  baseUrl: string,
  sessionId: string,
): Promise<{ recreated: boolean; aborted: boolean }> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/sandbox/recreate`, {
    method: 'POST',
    credentials: 'include',
  });
  const body: { recreated?: boolean; aborted?: boolean; error?: string } = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Failed to recreate sandbox (${res.status})`);
  return { recreated: body.recreated === true, aborted: body.aborted === true };
}

/** A rebase the code host had not finished when the request that started it was answered. */
export type SessionBackgroundRebase = { id: string } & (
  | { status: 'pending' }
  /** Factory stopped waiting and can resume checking this attempt. */
  | { status: 'recoverable' }
  /** The session's checkout is on the rebased branch. */
  | { status: 'synced'; headSha: string }
  /** The code host rebased, but the checkout could not follow; `error` says how to finish it. */
  | { status: 'unsynced'; headSha: string; error: string }
  /** The code host refused the rebase or reported a failure. */
  | { status: 'failed'; error: string }
);

/** The change request a session opened on its code host, and whether the viewer may rebase it. */
export interface SessionChangeRequestState {
  changeRequest: {
    provider: string;
    id: string;
    url: string;
    state: 'open' | 'closed';
    merged: boolean;
    headSha: string;
    baseBranch: string;
    /** The code host says the branch must be rebased before it can merge. */
    needsRebase: boolean;
  } | null;
  canRebase: boolean;
  /** Present while a rebase runs past its request, and for a while after it settles. */
  rebase?: SessionBackgroundRebase;
}

export async function getSessionChangeRequest(baseUrl: string, sessionId: string): Promise<SessionChangeRequestState> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/change-request`, {
    headers: { Accept: 'application/json' },
    credentials: 'include',
  });
  return readJsonOrThrow<SessionChangeRequestState>(res, 'Failed to load the change request');
}

export type RebasedSessionChangeRequest =
  | {
      /** Factory is still polling for the outcome of the rebase. */
      pending: true;
    }
  | {
      pending: false;
      headSha: string;
      /** False when the code host rebased but the session's checkout could not follow; `error` says why. */
      checkoutSynced: boolean;
      error?: string;
    };

/** The merge request, commit and destination the viewer reviewed. */
export type RebaseConfirmation = Pick<
  NonNullable<SessionChangeRequestState['changeRequest']>,
  'id' | 'headSha' | 'baseBranch'
> & { resumeAttemptId?: string };

export async function rebaseSessionChangeRequest(
  baseUrl: string,
  sessionId: string,
  confirmation: RebaseConfirmation,
): Promise<RebasedSessionChangeRequest> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/change-request/rebase`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      confirmation.resumeAttemptId
        ? { resumeAttemptId: confirmation.resumeAttemptId }
        : {
            expectedHeadSha: confirmation.headSha,
            expectedBaseBranch: confirmation.baseBranch,
            expectedChangeRequestId: confirmation.id,
          },
    ),
  });
  const body: { headSha?: string; checkoutSynced?: boolean; pending?: boolean; error?: string } = await res
    .json()
    .catch(() => ({}));
  if (res.ok && body.pending === true) return { pending: true };
  if (!res.ok || !body.headSha) throw new Error(body.error ?? `Failed to rebase (${res.status})`);
  return {
    pending: false,
    headSha: body.headSha,
    checkoutSynced: body.checkoutSynced === true,
    ...(body.error ? { error: body.error } : {}),
  };
}

/** Reboot the session's sandbox, keeping its files. A sandbox that was already gone is recreated. */
export async function restartSessionSandbox(
  baseUrl: string,
  sessionId: string,
): Promise<{ restarted: boolean; recreated: boolean; aborted: boolean }> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/sandbox/restart`, {
    method: 'POST',
    credentials: 'include',
  });
  const body: { restarted?: boolean; recreated?: boolean; aborted?: boolean; error?: string } = await res
    .json()
    .catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Failed to restart sandbox (${res.status})`);
  return { restarted: body.restarted === true, recreated: body.recreated === true, aborted: body.aborted === true };
}

/** Start the session's sandbox without sending it a message. Resolves once it's running. */
export async function startSessionSandbox(baseUrl: string, sessionId: string): Promise<void> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/sandbox/start`, {
    method: 'POST',
    credentials: 'include',
  });
  const body: { error?: string } = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Failed to start sandbox (${res.status})`);
}

/** Ask the title model to re-name a session's conversation. Resolves to the new title. */
export async function regenerateSessionTitle(baseUrl: string, sessionId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/title`, {
    method: 'POST',
    credentials: 'include',
  });
  const body: { title?: string; error?: string } = await res.json().catch(() => ({}));
  if (!res.ok || !body.title) throw new Error(body.error ?? `Failed to rename session (${res.status})`);
  return body.title;
}

/** Store the title a person typed for a session. Resolves to the title as saved. */
export async function renameSession(baseUrl: string, sessionId: string, title: string): Promise<string> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/title`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ title }),
  });
  const body: { title?: string; error?: string } = await res.json().catch(() => ({}));
  if (!res.ok || !body.title) throw new Error(body.error ?? `Failed to rename session (${res.status})`);
  return body.title;
}

/** Approve or decline the tool call a card's phase session waits on. Its owner, an admin, or anyone following the card may. */
export async function answerParkedApproval(
  baseUrl: string,
  sessionId: string,
  decision: 'approve' | 'decline',
  toolCallId?: string,
): Promise<void> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/parked-approval`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ decision, ...(toolCallId ? { toolCallId } : {}) }),
  });
  if (res.ok) return;
  const body: { error?: string } = await res.json().catch(() => ({}));
  throw new Error(body.error ?? `Failed to answer the approval (${res.status})`);
}

export type UserSessionVisibility = FactoryUserSession['visibility'];

/** Owner-only: share a session with the organization or make it private again. */
export async function setUserSessionVisibility(
  baseUrl: string,
  sessionId: string,
  visibility: UserSessionVisibility,
): Promise<FactoryUserSession> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/visibility`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ visibility }),
  });
  // The server explains refusals (a running session, a Factory run, storage still starting); show its words.
  if (!res.ok) {
    const reason = await res
      .json()
      .then((payload: { error?: unknown }) => (typeof payload.error === 'string' ? payload.error : null))
      .catch(() => null);
    if (reason) throw Object.assign(new Error(reason), { status: res.status });
  }
  const body = await readJsonOrThrow<{ session: FactoryUserSessionPayload }>(
    res,
    'Failed to change session visibility',
  );
  return normalizeUserSession(body.session);
}

/** Move a teammate's org-visible session to the viewer. `expectedOwnerId` is the owner the viewer saw; the server refuses a stale one with 409 and says why. */
export async function takeUserSessionOwnership(
  baseUrl: string,
  sessionId: string,
  expectedOwnerId: string,
): Promise<FactoryUserSession> {
  const res = await fetch(`${baseUrl}/web/user-sessions/${encodeURIComponent(sessionId)}/owner`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ expectedOwnerId }),
  });
  const body: { session?: FactoryUserSessionPayload; error?: string } = await res.json().catch(() => ({}));
  if (!res.ok || !body.session) throw new Error(body.error ?? `Failed to take ownership (${res.status})`);
  return normalizeUserSession(body.session);
}
