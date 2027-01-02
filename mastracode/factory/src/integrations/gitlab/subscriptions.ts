import { UniqueViolationError } from '@mastra/core/storage';

import type { IntegrationStorageHandle, IntegrationSubscription } from '../../storage/domains/integrations/base.js';
import { trimEdgeSlashes } from './path-slashes.js';

export type GitLabSignalSubscriptionSource = 'auto-create-change-request' | 'explicit-tool';
export type GitLabSignalSubscriptionStatus = 'open' | 'closed' | 'merged';

export interface GitLabSignalSubscriptionData {
  /** Normalized GitLab instance host. */
  host: string;
  /** Immutable numeric GitLab project id, as stored on the repository row. */
  projectId: string;
  /** Project `path_with_namespace`, used for links and summaries. */
  projectPath: string;
  projectRepositoryId: string;
  /** The stored connection id of the installation the link was created under. */
  installationExternalId: string;
  /** Merge request IID. */
  changeRequestId: string;
  ownerId: string;
  source: GitLabSignalSubscriptionSource;
  subscribedByUserId: string | null;
}

export type GitLabSignalSubscriptionRow = IntegrationSubscription<GitLabSignalSubscriptionData>;
export type GitLabSubscriptionStorage = IntegrationStorageHandle<
  Record<string, unknown>,
  Record<string, unknown>,
  GitLabSignalSubscriptionData
>;

export interface SubscribeToMergeRequestInput {
  orgId: string;
  host: string;
  projectId: string;
  projectPath: string;
  projectRepositoryId: string;
  installationExternalId: string;
  changeRequestId: string;
  sessionId: string;
  ownerId: string;
  resourceId: string;
  threadId: string;
  source: GitLabSignalSubscriptionSource;
  subscribedByUserId?: string;
}

/** A thread's subscriptions, found by the session that owns it or (for older callers) by its resource. */
export type GitLabThreadSubscriptionTarget =
  | { orgId: string; sessionId: string; threadId: string }
  | { orgId: string; resourceId: string; threadId: string };

export interface MergeRequestSubscriptionTarget {
  orgId: string;
  host: string;
  projectId: string;
  changeRequestId: string;
}

export type GitLabWebhookMergeRequestTarget = Omit<MergeRequestSubscriptionTarget, 'orgId'>;

export function normalizeSubscriptionHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

export function mergeRequestTargetKey(input: GitLabWebhookMergeRequestTarget): string {
  return `change-request:gitlab:${normalizeSubscriptionHost(input.host)}:${input.projectId}:${input.changeRequestId}`;
}

export function mergeRequestUrl(host: string, projectPath: string, changeRequestId: string | number): string {
  return `https://${normalizeSubscriptionHost(host)}/${trimEdgeSlashes(projectPath)}/-/merge_requests/${changeRequestId}`;
}

/**
 * Whether a row is this organization's row for the session's thread. Same rule as GitHub: the
 * unique index allows one row per target, session and thread, so `resourceId` stays out of the
 * match, and the organization check keeps another organization's row out of reach.
 */
function sameSession(row: GitLabSignalSubscriptionRow, input: SubscribeToMergeRequestInput): boolean {
  return row.orgId === input.orgId && row.sessionId === input.sessionId && row.threadId === input.threadId;
}

/** This organization's row for the session's thread on the merge request, if any. */
async function findSessionRow(
  targetKey: string,
  input: SubscribeToMergeRequestInput,
  storage: GitLabSubscriptionStorage,
): Promise<GitLabSignalSubscriptionRow | undefined> {
  return (await storage.subscriptions.listByTarget(targetKey)).find(row => sameSession(row, input));
}

/** Mark a subscription `open` again when it was retired, and return it as open. */
async function reopen(
  row: GitLabSignalSubscriptionRow,
  storage: GitLabSubscriptionStorage,
): Promise<GitLabSignalSubscriptionRow> {
  if (row.status !== 'open') await storage.subscriptions.updateStatus(row.id, 'open');
  return { ...row, status: 'open' };
}

/**
 * Subscribe a session's thread to a merge request, returning its one row for that merge request,
 * reopened when it was retired. A row recorded under another resource keeps that resource. A
 * concurrent call for the same session and thread loses on the unique index and returns the row
 * the other call created. Throws the `UniqueViolationError` when the conflicting row belongs to
 * another organization.
 */
export async function subscribeToMergeRequest(
  input: SubscribeToMergeRequestInput,
  storage: GitLabSubscriptionStorage,
): Promise<GitLabSignalSubscriptionRow> {
  const targetKey = mergeRequestTargetKey(input);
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
        host: normalizeSubscriptionHost(input.host),
        projectId: input.projectId,
        projectPath: input.projectPath,
        projectRepositoryId: input.projectRepositoryId,
        installationExternalId: input.installationExternalId,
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
export async function unsubscribeFromMergeRequest(
  input: SubscribeToMergeRequestInput,
  storage: GitLabSubscriptionStorage,
): Promise<void> {
  const rows = await storage.subscriptions.listByTarget(mergeRequestTargetKey(input));
  await Promise.all(rows.filter(row => sameSession(row, input)).map(row => storage.subscriptions.delete(row.id)));
}

export async function listMergeRequestSubscriptionsForThread(
  input: GitLabThreadSubscriptionTarget,
  storage: GitLabSubscriptionStorage,
): Promise<GitLabSignalSubscriptionRow[]> {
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
  // Same as GitHub: a user session addresses itself by its own id while its
  // rows name the owning Factory project, so fall back to the session's rows.
  const owned = await storage.subscriptions.listBySession(input.resourceId);
  return owned.filter(row => row.orgId === input.orgId && row.threadId === input.threadId);
}

export async function listMergeRequestSubscriptions(
  input: MergeRequestSubscriptionTarget,
  storage: GitLabSubscriptionStorage,
): Promise<GitLabSignalSubscriptionRow[]> {
  const rows = await storage.subscriptions.listByTarget(mergeRequestTargetKey(input));
  return rows.filter(row => row.orgId === input.orgId && row.status === 'open');
}

export async function listMergeRequestSubscriptionsForWebhook(
  input: GitLabWebhookMergeRequestTarget,
  options: { includeTerminal?: boolean } | undefined,
  storage: GitLabSubscriptionStorage,
): Promise<GitLabSignalSubscriptionRow[]> {
  const rows = await storage.subscriptions.listByTarget(mergeRequestTargetKey(input));
  return options?.includeTerminal ? rows : rows.filter(row => row.status === 'open');
}

export function retireMergeRequestSubscription(
  id: string,
  status: GitLabSignalSubscriptionStatus,
  storage: GitLabSubscriptionStorage,
): Promise<void> {
  return storage.subscriptions.updateStatus(id, status);
}

/**
 * Retire every open subscription for a merge request that reached a terminal
 * state outside the webhook path (the reconcile sweep), so the thread's MR chip
 * and the workspace row do not stay `open` on a deployment GitLab cannot reach.
 */
export async function retireMergeRequestSubscriptions(
  input: GitLabWebhookMergeRequestTarget & { merged: boolean },
  storage: GitLabSubscriptionStorage,
): Promise<void> {
  const rows = await storage.subscriptions.listByTarget(mergeRequestTargetKey(input));
  await Promise.all(
    rows
      .filter(row => row.status === 'open')
      .map(row => storage.subscriptions.updateStatus(row.id, input.merged ? 'merged' : 'closed')),
  );
}
