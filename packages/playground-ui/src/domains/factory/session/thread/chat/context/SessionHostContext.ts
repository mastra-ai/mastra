import type { FactoryProject, FactoryUserSession, LiveSessionResponse, WorkItem } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { AnchorHTMLAttributes, ComponentType, ForwardRefExoticComponent, RefAttributes } from 'react';

import type { ModelDefaultsAnchor, SettingsSection, VOICE_INPUT_ANCHOR } from '../services/sessionSettings';

import type { TranscriptSubmitPlanProps } from '@/domains/chat/transcript/components/slots';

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
  /**
   * Whether the person is headed to another page than this one, read when called: a navigation they asked for
   * that hasn't finished, or one that finished while this page is still on screen. A replace the session view
   * makes on its own then, such as a started session opening its thread, is skipped so it never overrides
   * where they went. Without it, every replace goes.
   */
  isNavigatingAway?(): boolean;
  links: SessionLinks;
  data: SessionHostData;
  /** Parts of the session view the host draws because they read its own backend. */
  slots?: SessionSlots;
  /**
   * The open session's workspace, once the host has read the session and it can be opened.
   * Absent on hosts without workspaces.
   */
  workspacePath?: string;
  /** What the empty composer asks for; defaults to "Ask Mastra Code". */
  composerPlaceholder?: string;
  /** The product name the tab title ends with; defaults to "Mastra Factory". */
  appTitle?: string;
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

export interface CreateUserSessionInput {
  projectId: string;
  projectRepositoryId: string;
  sessionId: string;
  title: string;
  visibility: 'private' | 'org';
}

/** Who is looking at the session, as far as the view needs to know. */
export interface SessionViewer {
  /** Whether the host signs people in at all; without it there is no one to tell apart. */
  authEnabled: boolean;
  user?: { userId?: string; name?: string; avatarUrl?: string };
}

/** Voice input for the composer. */
export interface SessionVoice {
  /** The project has no voice model set up, so the button links to settings instead of dictating. */
  needsSetup: boolean;
  transcribe(clip: Blob): Promise<{ text: string }>;
  /** Opens a live transcription session, or says to record a clip instead. */
  startLiveSession(): Promise<LiveSessionResponse>;
}

/** A `submit_plan` call's plan file, read from the open session's workspace. */
export interface SessionPlanFileRequest {
  path: string;
  toolCallId: string;
}

/**
 * The project, viewer and session records a session view shows, as the host read them, and the
 * writes it makes to them. A record is absent until the host has it; the view never waits on one.
 */
export interface SessionHostData {
  project?: FactoryProject;
  viewer?: SessionViewer;
  /** The routed session's record. */
  userSession?: FactoryUserSession;
  /** The project's sessions parked on a person's answer. Absent where sessions don't park. */
  parkedSessionIds?: readonly string[];
  /** Absent where the composer takes no voice input. */
  voice?: SessionVoice;
  /** Lets the viewer take a teammate's session. Absent where sessions have one owner. */
  takeSessionOwnership?(input: { sessionId: string; expectedOwnerId: string }): Promise<void>;
  /** Reads the markdown a `submit_plan` call points at; undefined when the file has none. Absent where sessions have no workspace. */
  readPlanFile?(request: SessionPlanFileRequest): Promise<string | undefined>;
  /** A run in the workspace ended, so what it changed is stale. */
  onWorkspaceRunCompleted?(workspacePath: string): void;
  /** A tool that can change files finished, so the files on screen are stale. */
  onWorkspaceFilesChanged?(workspacePath: string): void;
  /**
   * Creates the session under its own record's cache entry, so a page reading
   * that record waits on the create. `toError` shapes a failed create.
   *
   * @deprecated Removed at the next major. The composer creates a session with it only on a user draft whose
   * host provides no start; provide `DraftSessionStartContext` instead, e.g. through `SessionView`'s `start`
   * from `useDraftSessionStart`.
   */
  createUserSession(input: CreateUserSessionInput, toError: (cause: unknown) => Error): Promise<FactoryUserSession>;
  answerParkedApproval(sessionId: string, decision: 'approve' | 'decline', toolCallId?: string): Promise<void>;
  onSessionTitleChanged(projectId: string | undefined, sessionId: string, title: string): Promise<void>;
  /** Refreshes the project's session lists and activity, and its cards. */
  invalidateSessions(projectId: string | undefined): Promise<void>;
}

export interface SessionSlots {
  /**
   * The `submit_plan` card, reading the plan file the call points at. Compose it from
   * `SubmitPlanCard` and `SubmitPlanCardSkeleton`. Without it a plan shows only when the call carries it inline.
   */
  SubmitPlan?: ComponentType<TranscriptSubmitPlanProps>;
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
