import type {
  BoardCatalogResponse,
  InstalledBoardInfo,
  LinkedRepositoryPayload,
  PullRequestSubscription,
  WorkItem,
} from '@mastra/client-js';
import { useMemo } from 'react';

import { useCardControls } from './use-card-controls';
import type { CardControlReads } from './use-card-controls';
import { useDraftCard, useSessionCard } from './use-card-session';
import type { SessionCard } from './use-card-session';
import type { SessionSubscriptionsRead } from './use-pull-request-subscriptions';

/** The open session's own record, as a host that reads one read it. */
export interface OpenSessionRead {
  /** The session's own title, shown while its thread has no card. */
  title: string | undefined;
  /** Whether a person opened the thread, rather than a card. */
  userThread: boolean;
  loading: boolean;
}

export interface CardSessionPanelOptions {
  /** The card the route drafts a session for; undefined off a card's draft. */
  workItemId: string | undefined;
  /** The open session and thread; undefined on a draft. */
  sessionId: string | undefined;
  threadId: string | undefined;
  /**
   * The card whose draft started the open session, once its thread owns the route: playground-ui's
   * `useContinuedCardDraftId`. Until the session's own card is read, the page shows this card as its
   * draft, so the header and panel stay through the first message.
   */
  draftedWorkItemId?: string;
  /** Who moves the card. */
  viewerId: string | undefined;
  /** The open session's own record. Hosts without a route for it omit the value. */
  session?: OpenSessionRead;
  /**
   * The open session's repository and the pull requests its thread follows, from
   * `useSessionSubscriptions`. Hosts without these routes omit the value.
   */
  subscriptions?: SessionSubscriptionsRead;
}

/** A part of the card panel: still read, or ready with what it shows. */
export type CardSessionPanelPart<T> = { status: 'pending' } | ({ status: 'ready' } & T);

/** The card a draft route starts a session for. */
export interface CardSessionDraft {
  /** The card, once its board's catalog has loaded. */
  item: WorkItem | undefined;
  board: InstalledBoardInfo | undefined;
  /** The project's boards; undefined when they couldn't be read. */
  boards: readonly InstalledBoardInfo[] | undefined;
  boardsFailed: boolean;
  /** The agents a phase may name, the default one first. Undefined until read, and from a server older than phase agents. */
  agents: BoardCatalogResponse['agents'];
}

/** What the session panel's body shows once every section it holds has been read. */
export interface CardSessionPanelOverview {
  repository: LinkedRepositoryPayload | undefined;
  subscriptions: readonly PullRequestSubscription[];
  cardFailed: boolean;
  repositoryFailed: boolean;
  pullRequestsFailed: boolean;
  boardsFailed: boolean;
}

/** The values of a card's session page: playground-ui's `CardSessionFrame` takes them as `panel`. */
export interface CardSessionPanel {
  /** Set on a card's draft, and on the thread it started until the session's own card is read. */
  draft: CardSessionDraft | undefined;
  /** The card holding the open thread. */
  sessionCard: SessionCard;
  /** The card's moves and decisions, read only while a card shows. */
  controls: CardControlReads;
  /** The header's title while the thread has no card. Undefined while the card is read: the session's own would flash, then go. */
  sessionTitle: string | undefined;
  /** The open session's repository slug and the pull requests its thread follows, for the stage bar. */
  pullRequests: { repository: string | undefined; subscriptions: readonly PullRequestSubscription[] };
  /** The boards couldn't be read, so the card's stage can't be moved. */
  boardsFailed: boolean;
  /** The side panel's heading. */
  subject: CardSessionPanelPart<{ title: string | undefined }> & { userThread: boolean };
  /** The side panel's body. All of it at once: a section arriving late would push down the ones under it. */
  overview: CardSessionPanelPart<CardSessionPanelOverview>;
}

const NO_SUBSCRIPTIONS: readonly PullRequestSubscription[] = [];

/**
 * Reads a card's session page: the card a draft starts a session for, or the card holding the open
 * thread, its moves, and the parts' read state. Pass the result as `panel` to playground-ui's
 * `CardSessionFrame`, which picks each part's skeleton, error or data. A route loader can prefetch
 * it, with the card's `useCardControls`, through `prefetchCardSessionPanel`.
 */
export function useCardSessionPanel(
  factoryProjectId: string | undefined,
  { workItemId, sessionId, threadId, draftedWorkItemId, viewerId, session, subscriptions }: CardSessionPanelOptions,
): CardSessionPanel {
  const sessionCard = useSessionCard(factoryProjectId, sessionId, threadId);
  // The session is bound to the card it was drafted for, so that card stands in until the session's is read.
  const draftId = workItemId ?? (sessionCard.loading ? draftedWorkItemId : undefined);
  const draftCard = useDraftCard(factoryProjectId, draftId);
  // Only a card's stage bar reads who holds the cards and moves them.
  const shownCard = draftId ? draftCard.item : sessionCard.item;
  const controls = useCardControls(shownCard ? factoryProjectId : undefined, viewerId);
  const { item: draftItem, board: draftBoard, catalog, agents: draftAgents } = draftCard;
  const draftBoardsFailed = catalog.data === undefined && catalog.error !== null;

  const draft = useMemo<CardSessionDraft | undefined>(
    () =>
      draftId
        ? {
            item: draftItem,
            board: draftBoard,
            boards: catalog.data ?? (draftBoardsFailed ? undefined : []),
            boardsFailed: draftBoardsFailed,
            agents: draftAgents,
          }
        : undefined,
    [draftId, draftItem, draftBoard, catalog.data, draftBoardsFailed, draftAgents],
  );

  const repository = subscriptions?.session.repository;
  const links = subscriptions?.links;
  const subscribed = links?.subscriptions ?? NO_SUBSCRIPTIONS;
  const overviewPending =
    sessionCard.loading ||
    Boolean(subscriptions?.session.loading) ||
    Boolean(links?.pending) ||
    (sessionCard.item !== undefined && sessionCard.boardsLoading);
  const subjectPending = sessionCard.loading || (!sessionCard.item && Boolean(session?.loading));
  const userThread = !sessionCard.loading && Boolean(session?.userThread);

  return {
    draft,
    sessionCard,
    controls,
    sessionTitle: sessionCard.loading ? undefined : session?.title,
    pullRequests: { repository: repository?.slug, subscriptions: subscribed },
    boardsFailed: sessionCard.boardsFailed,
    subject: subjectPending
      ? { status: 'pending', userThread }
      : { status: 'ready', title: session?.title, userThread },
    overview: overviewPending
      ? { status: 'pending' }
      : {
          status: 'ready',
          repository,
          subscriptions: subscribed,
          cardFailed: sessionCard.failed,
          repositoryFailed: Boolean(subscriptions?.session.failed),
          pullRequestsFailed: Boolean(subscriptions?.session.failed || links?.failed),
          boardsFailed: sessionCard.boardsFailed,
        },
  };
}
