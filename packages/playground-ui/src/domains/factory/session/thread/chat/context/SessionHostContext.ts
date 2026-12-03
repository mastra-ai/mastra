import type {
  FactoryProject,
  FactoryProjectPayload,
  FactoryUserSession,
  LinkedRepositoryPayload,
  WorkItem,
  ChangeRequestProvider,
  PullRequestSubscription,
  InstalledBoardInfo,
} from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { createContext, useContext } from 'react';
import type { AnchorHTMLAttributes, ForwardRefExoticComponent, RefAttributes } from 'react';

import type { ModelDefaultsAnchor, SettingsSection, VOICE_INPUT_ANCHOR } from '../services/sessionSettings';

export { VOICE_INPUT_ANCHOR } from '../services/sessionSettings';

/** The settings pages a session links to. */
export type SessionSettingsSection = SettingsSection;

/** Places on the settings pages a session links to. */
export type SessionSettingsAnchor = ModelDefaultsAnchor | typeof VOICE_INPUT_ANCHOR;

export interface SessionLinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  /** Lets the destination return to the current page. */
  returnHere?: boolean;
}

export interface SessionNavigateOptions {
  replace?: boolean;
  state?: unknown;
  returnHere?: boolean;
}

/** Which kind of page the session is shown on. */
export type SessionRouteKind = 'thread' | 'user-thread' | 'draft' | 'user-draft' | 'card-draft' | 'none';

/**
 * What a session view needs from the app that hosts it: where it is, how to
 * link and navigate, and where the pages it links to live.
 */
export interface SessionHost {
  factoryProjectId: string | undefined;
  sessionId: string | undefined;
  threadId: string | undefined;
  draftSessionId: string | undefined;
  /** The card a `card-draft` page starts a session for; absent on every other page. */
  workItemId?: string;
  routeKind: SessionRouteKind;
  location: { pathname: string; search: string; state: unknown };
  LinkComponent: ForwardRefExoticComponent<SessionLinkProps & RefAttributes<HTMLAnchorElement>>;
  navigate(href: string | { pathname: string; search?: string }, options?: SessionNavigateOptions): void;
  links: SessionLinks;
  data: SessionHostData;
  /** What the empty composer asks for; defaults to "Ask Mastra Code". */
  composerPlaceholder?: string;
}

export interface SessionLinks {
  settings(section: SessionSettingsSection, anchor?: SessionSettingsAnchor): string;
  thread(thread: { sessionId: string; threadId: string }): string;
  userThread(threadId: string): string;
  newUserSession(): string;
  /** A thread opened from a channel; Factory resolves its session. */
  channelThread(threadId: string): string;
  knowledgePage(pageId: string): string;
  /** A project's landing page. */
  project(projectId: string): string;
  /** A card, opened on the session it shows or a draft that starts one. */
  card(workItemId: string): string;
  /** The board a card's source belongs on. */
  workItemBoard(item: Pick<WorkItem, 'source'> & { readonly board?: string | null }): string;
}

/** A project's sessions, split into shared workspaces and the viewer's own sessions. */
export interface SessionList {
  workspaces: FactoryUserSession[];
  userSessions: FactoryUserSession[];
}

export interface CreateUserSessionInput {
  projectId: string;
  projectRepositoryId: string;
  sessionId: string;
  title: string;
  visibility: 'private' | 'org';
}

/**
 * The project, viewer and session records a session view reads, and the writes
 * it makes to them. Hooks keep the host's cache, so loading and error states
 * are the host's own.
 */
/** Who is looking at the session, as far as the view needs to know. */
export interface SessionViewer {
  /** Whether the host signs people in at all; without it there is no one to tell apart. */
  authEnabled: boolean;
  user?: { userId?: string; name?: string; avatarUrl?: string };
}

export interface SessionTakeOwnership {
  mutate(input: { sessionId: string; expectedOwnerId: string }): void;
  isPending: boolean;
}

export interface SessionHostData {
  /** Lets the viewer take a teammate's session. Absent where sessions have one owner. */
  useTakeSessionOwnership?: (projectId: string | undefined) => SessionTakeOwnership;
  useProject(projectId: string | undefined): UseQueryResult<FactoryProject | undefined>;
  useProjects(): UseQueryResult<FactoryProject[]>;
  /** The project's model and thinking defaults. */
  useProjectSettings(projectId: string | undefined): UseQueryResult<FactoryProjectPayload | undefined>;
  useViewer(options?: { monitorSession?: boolean }): UseQueryResult<SessionViewer>;
  useUserSession(sessionId: string | undefined): UseQueryResult<FactoryUserSession>;
  useSessionList(projectId: string | undefined): UseQueryResult<SessionList>;
  /**
   * Creates the session under its own record's cache entry, so a page reading
   * that record waits on the create. `toError` shapes a failed create.
   */
  createUserSession(input: CreateUserSessionInput, toError: (cause: unknown) => Error): Promise<FactoryUserSession>;
  answerParkedApproval(sessionId: string, decision: 'approve' | 'decline', toolCallId?: string): Promise<void>;
  onSessionTitleChanged(projectId: string | undefined, sessionId: string, title: string): Promise<void>;
  /** Refreshes the project's session lists and activity, and its cards. */
  invalidateSessions(projectId: string | undefined): Promise<void>;
  /** The card the open thread works on. Absent where sessions have no cards. */
  useSessionCard?(): SessionCardState;
  /** The repository the open session works in. */
  useSessionRepository?(): SessionRepositoryState;
  /** Pull requests a thread follows. Absent where threads can't follow pull requests. */
  pullRequestSubscriptions?: {
    use(
      sessionId: string,
      threadId: string | undefined,
      provider: ChangeRequestProvider,
      enabled: boolean,
    ): UseQueryResult<PullRequestSubscription[]>;
    invalidate(sessionId: string, threadId: string | undefined, provider: ChangeRequestProvider): void;
  };
}

/** The card the open thread works on, with the session's other cards and the boards they sit on. */
export interface SessionCardState {
  item: WorkItem | undefined;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo | undefined;
  boards: readonly InstalledBoardInfo[] | undefined;
  loading: boolean;
  failed: boolean;
  boardsLoading: boolean;
  boardsFailed: boolean;
}

export interface SessionRepositoryState {
  repository: LinkedRepositoryPayload | undefined;
  provider: ChangeRequestProvider;
  loading: boolean;
  failed: boolean;
}

export const SessionHostContext = createContext<SessionHost | null>(null);

export function useSessionHost(): SessionHost {
  const host = useContext(SessionHostContext);
  if (!host) throw new Error('useSessionHost must be used within a SessionHostContext provider');
  return host;
}

/** The routed session: a workspace thread's session, or a user session, whose thread id is its session id. */
export function useRouteSessionId(): string | undefined {
  const { sessionId, threadId } = useSessionHost();
  return sessionId ?? threadId;
}
