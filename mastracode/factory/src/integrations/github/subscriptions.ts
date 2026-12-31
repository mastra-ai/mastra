import { UniqueViolationError } from '@mastra/core/storage';

import type { IntegrationStorageHandle, IntegrationSubscription } from '../../storage/domains/integrations/base.js';

export type GithubSignalSubscriptionSource = 'auto-gh-pr-create' | 'factory-pr-create' | 'explicit-tool';
export type GithubSignalSubscriptionStatus = 'open' | 'closed' | 'merged';

export interface GithubSignalSubscriptionData {
  installationExternalId: string;
  projectRepositoryId: string;
  repositoryExternalId: string;
  repositorySlug: string;
  changeRequestId: string;
  ownerId: string;
  source: GithubSignalSubscriptionSource;
  subscribedByUserId: string | null;
}

export type GithubSignalSubscriptionRow = IntegrationSubscription<GithubSignalSubscriptionData>;
export type GithubSubscriptionStorage = IntegrationStorageHandle<
  Record<string, unknown>,
  Record<string, unknown>,
  GithubSignalSubscriptionData
>;

export interface SubscribeToPullRequestInput {
  orgId: string;
  installationExternalId: string;
  projectRepositoryId: string;
  repositoryExternalId: string;
  repositorySlug: string;
  changeRequestId: string;
  sessionId: string;
  ownerId: string;
  resourceId: string;
  threadId: string;
  source: GithubSignalSubscriptionSource;
  subscribedByUserId?: string;
}

/** A thread's subscriptions, found by the session that owns it or (for older callers) by its resource. */
export type ThreadSubscriptionTarget =
  | { orgId: string; sessionId: string; threadId: string }
  | { orgId: string; resourceId: string; threadId: string };

export interface PullRequestSubscriptionTarget {
  orgId: string;
  installationExternalId: string;
  repositoryExternalId: string;
  changeRequestId: string;
}

export type GithubWebhookPullRequestTarget = Omit<PullRequestSubscriptionTarget, 'orgId'>;

export function changeRequestTargetKey(input: GithubWebhookPullRequestTarget): string {
  return `change-request:${input.installationExternalId}:${input.repositoryExternalId}:${input.changeRequestId}`;
}

/**
 * Whether a row is this organization's row for the session's thread. The unique index allows one
 * row per target, session and thread, so `resourceId` stays out of the match: a row recorded under
 * an older resource is still the session's row. The organization check keeps a row of another
 * organization with the same session and thread out of reach.
 */
function sameSession(row: GithubSignalSubscriptionRow, input: SubscribeToPullRequestInput): boolean {
  return row.orgId === input.orgId && row.sessionId === input.sessionId && row.threadId === input.threadId;
}

/** This organization's row for the session's thread on the pull request, if any. */
async function findSessionRow(
  targetKey: string,
  input: SubscribeToPullRequestInput,
  storage: GithubSubscriptionStorage,
): Promise<GithubSignalSubscriptionRow | undefined> {
  return (await storage.subscriptions.listByTarget(targetKey)).find(row => sameSession(row, input));
}

/** Mark a subscription `open` again when it was retired, and return it as open. */
async function reopen(
  row: GithubSignalSubscriptionRow,
  storage: GithubSubscriptionStorage,
): Promise<GithubSignalSubscriptionRow> {
  if (row.status !== 'open') await storage.subscriptions.updateStatus(row.id, 'open');
  return { ...row, status: 'open' };
}

/**
 * Subscribe a session's thread to a pull request, returning its one row for that pull request,
 * reopened when it was retired. A row recorded under another resource keeps that resource. A
 * concurrent call for the same session and thread loses on the unique index and returns the row
 * the other call created. Throws the `UniqueViolationError` when the conflicting row belongs to
 * another organization.
 */
export async function subscribeToPullRequest(
  input: SubscribeToPullRequestInput,
  storage: GithubSubscriptionStorage,
): Promise<GithubSignalSubscriptionRow> {
  const targetKey = changeRequestTargetKey(input);
  const existing = await findSessionRow(targetKey, input, storage);
  if (existing) return reopen(existing, storage);

  try {
    return await storage.subscriptions.create({
      orgId: input.orgId,
      targetKey,
      sessionId: input.sessionId,
      resourceId: input.resourceId,
      threadId: input.threadId,
      status: 'open',
      data: {
        installationExternalId: input.installationExternalId,
        projectRepositoryId: input.projectRepositoryId,
        repositoryExternalId: input.repositoryExternalId,
        repositorySlug: input.repositorySlug,
        changeRequestId: input.changeRequestId,
        ownerId: input.ownerId,
        source: input.source,
        subscribedByUserId: input.subscribedByUserId ?? null,
      },
    });
  } catch (error) {
    if (!(error instanceof UniqueViolationError)) throw error;
    // A concurrent call inserted the row after our lookup. When the conflicting row belongs to
    // another organization (a forged session id) the lookup misses and the violation propagates.
    const winner = await findSessionRow(targetKey, input, storage);
    if (!winner) throw error;
    return reopen(winner, storage);
  }
}

/** Delete this organization's row for the session's thread, whatever resource it was recorded under. */
export async function unsubscribeFromPullRequest(
  input: SubscribeToPullRequestInput,
  storage: GithubSubscriptionStorage,
): Promise<void> {
  const rows = await storage.subscriptions.listByTarget(changeRequestTargetKey(input));
  await Promise.all(rows.filter(row => sameSession(row, input)).map(row => storage.subscriptions.delete(row.id)));
}

export async function listPullRequestSubscriptionsForThread(
  input: ThreadSubscriptionTarget,
  storage: GithubSubscriptionStorage,
): Promise<GithubSignalSubscriptionRow[]> {
  if ('sessionId' in input) {
    const owned = await storage.subscriptions.listBySession(input.sessionId);
    return owned.filter(row => row.orgId === input.orgId && row.threadId === input.threadId);
  }
  const rows = await storage.subscriptions.listByThread(input.resourceId, input.threadId);
  const matching = rows.filter(
    row =>
      row.orgId === input.orgId &&
      row.resourceId === input.resourceId &&
      row.threadId === input.threadId,
  );
  if (matching.length > 0) return matching;
  // A user session is addressed by its own id (its thread is its session), but
  // its subscriptions were recorded under the Factory project that owns the
  // repository. Answer those rows for the session that created them.
  const owned = await storage.subscriptions.listBySession(input.resourceId);
  return owned.filter(row => row.orgId === input.orgId && row.threadId === input.threadId);
}

export async function listPullRequestSubscriptions(
  input: PullRequestSubscriptionTarget,
  storage: GithubSubscriptionStorage,
): Promise<GithubSignalSubscriptionRow[]> {
  const rows = await storage.subscriptions.listByTarget(changeRequestTargetKey(input));
  return rows.filter(row => row.orgId === input.orgId && row.status === 'open');
}

export async function listPullRequestSubscriptionsForWebhook(
  input: GithubWebhookPullRequestTarget,
  options: { includeTerminal?: boolean } | undefined,
  storage: GithubSubscriptionStorage,
): Promise<GithubSignalSubscriptionRow[]> {
  const rows = await storage.subscriptions.listByTarget(changeRequestTargetKey(input));
  return options?.includeTerminal ? rows : rows.filter(row => row.status === 'open');
}

export function retirePullRequestSubscription(
  id: string,
  status: GithubSignalSubscriptionStatus,
  storage: GithubSubscriptionStorage,
): Promise<void> {
  return storage.subscriptions.updateStatus(id, status);
}

export async function retirePullRequestSubscriptions(
  input: PullRequestSubscriptionTarget,
  storage: GithubSubscriptionStorage,
): Promise<void> {
  const rows = await listPullRequestSubscriptions(input, storage);
  await Promise.all(rows.map(row => storage.subscriptions.updateStatus(row.id, 'closed')));
}
