import {
  USER_BRANCH_PREFIX,
  USER_SESSION_BRANCH_PREFIX,
  chatPlatformOf,
  isPullRequestSource,
} from '@internal/factory-contract';
import type { ChatPlatform } from '@internal/factory-contract';

import type { WorkItem, WorkItemBoardSource as WorkItemSource, FactoryUserSession } from '@mastra/client-js';

const GITHUB_REVIEW_BRANCH = /^factory\/pr-([1-9]\d*)$/;
const GITLAB_REVIEW_BRANCH = /^factory\/gitlab-mr-([1-9]\d*)-[a-z0-9]+$/;

export interface SessionOwnerDetails {
  name: string;
  avatarUrl?: string;
}

export interface SessionViewerProfile {
  userId?: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
}

/** A session the Factory itself owns: automatic work no person started. */
export function isFactoryOwnedSession(session: Pick<FactoryUserSession, 'userId'>): boolean {
  return session.userId.startsWith('factory-project:');
}

export function getSessionOwnerDetails(
  session: { userId: string; owner?: { name?: string; avatarUrl?: string } },
  viewer: SessionViewerProfile | undefined,
): SessionOwnerDetails {
  const isViewer = Boolean(viewer?.userId) && session.userId === viewer?.userId;
  const name =
    (isViewer && (viewer?.name?.trim() || viewer?.email?.trim())) ||
    session.owner?.name?.trim() ||
    (isFactoryOwnedSession(session) ? 'Factory' : session.userId);
  const avatarUrl = (isViewer && viewer?.avatarUrl?.trim()) || session.owner?.avatarUrl?.trim();
  return {
    name,
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

export function getFactorySessionKind(session: FactoryUserSession, workItem: WorkItem | undefined): 'work' | 'review' {
  if (workItem && isPullRequestSource(workItem.source)) return 'review';
  if (!workItem && getReviewBranchIdentifier(session.branch)) return 'review';
  return 'work';
}

/** Where a sidebar session came from: a user's own session, a chat thread, or the source of the work it runs. */
export type SessionSource = WorkItemSource | 'user' | `${ChatPlatform}-thread`;

/** Falls back to the branch when the session's work item isn't loaded. */
export function getFactorySessionSource(
  session: Pick<FactoryUserSession, 'branch'>,
  workItem: Pick<WorkItem, 'source'> | undefined,
): Exclude<SessionSource, 'user'> {
  if (workItem) return workItem.source;
  if (GITHUB_REVIEW_BRANCH.test(session.branch)) return 'github-pr';
  if (GITLAB_REVIEW_BRANCH.test(session.branch)) return 'gitlab-pr';
  const platform = chatPlatformOf(session.branch);
  return platform ? `${platform}-thread` : 'manual';
}

export function getReviewBranchIdentifier(branch: string): string | undefined {
  const github = GITHUB_REVIEW_BRANCH.exec(branch);
  if (github) return `#${github[1]}`;
  const gitlab = GITLAB_REVIEW_BRANCH.exec(branch);
  return gitlab ? `!${gitlab[1]}` : undefined;
}

export function isAutomaticUserSessionBranch(session: Pick<FactoryUserSession, 'branch' | 'sessionId'>): boolean {
  return session.branch === `${USER_SESSION_BRANCH_PREFIX}${session.sessionId}`;
}

export function getUserSessionLabel(session: { title?: string | null; branch: string; sessionId: string }): string {
  const title = session.title?.trim();
  if (title) return title;
  if (!session.branch.startsWith(USER_BRANCH_PREFIX)) return session.branch;
  if (isAutomaticUserSessionBranch(session)) return 'New session';
  return session.branch.slice(USER_BRANCH_PREFIX.length);
}
