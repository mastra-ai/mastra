import { cardThreadSession } from '@internal/factory-contract';
import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';
import { useEffect, useEffectEvent } from 'react';
import type { ReactNode } from 'react';

import { currentItemStage } from '../card/board-stages';
import type { CardControls } from '../card-panel/card-controls';
import { CardDraftEmptyState } from '../card-panel/card-draft-empty-state';
import { SessionView } from '../session/thread/chat/components/SessionView';
import type { DraftSessionStart } from '../session/thread/chat/context/DraftSessionStartContext';
import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import { useContinueIntoThread } from '../session/thread/chat/context/transcriptKey';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { LoadErrorState } from '@/ds/components/LoadErrorState';
import { Skeleton } from '@/ds/components/Skeleton';

/** The column a draft page lays its content in, a card's or a new session's. */
export const draftPageClass = 'mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-8 px-4 py-16 md:px-6';

/** How a card's draft starts its session, and which sessions that start made. */
export interface CardDraftStart extends DraftSessionStart {
  /** Whether `sessionId` is the one this draft's Start created, or is creating. */
  ownsSession(sessionId: string): boolean;
}

export interface CardDraftViewProps {
  /** The card the page drafts for. The host keeps it once the started thread owns the route. */
  item: WorkItem;
  /** The board the card sits on. */
  board: InstalledBoardInfo | undefined;
  start: CardDraftStart;
  /** Shown in the started thread before its first message lands. */
  emptyThreadState: ReactNode;
  /** Who holds the card, and the moves and decisions the host sends: `useCardControls` from `@mastra/react`. Without it the draft offers no actions. */
  controls?: CardControls;
  /** Drawn instead of the draft while the host can't start a session, e.g. no model configured. */
  unconfigured?: (item: WorkItem) => ReactNode;
  /** Shown above the draft's composer. */
  notices?: ReactNode;
  /** Mounted beside the transcript, in the draft and in the thread it starts. */
  children?: ReactNode;
}

/**
 * The page of a card with no session yet. Its first message starts the card's session, and the
 * thread opens in place: the transcript stays mounted, so the message stays on screen. A card that
 * already has a session someone else started opens that session instead.
 *
 * Needs `SessionHost.workItemId` set to the card while the route is the card's draft. The host reads
 * the card and draws `CardDraftView.Skeleton`, `CardDraftView.Error` or `CardDraftView.NotFound`
 * until it has one.
 */
export function CardDraftView({
  item,
  board,
  start,
  controls,
  emptyThreadState,
  unconfigured,
  notices,
  children,
}: CardDraftViewProps) {
  const { factoryProjectId, workItemId: routedWorkItemId } = useSessionHost();
  const continueIntoThread = useContinueIntoThread();
  const cardSession = cardThreadSession(item, board?.phases, currentItemStage(item, board) ?? '');
  const openedSession =
    routedWorkItemId && cardSession && !start.ownsSession(cardSession.sessionId) ? cardSession : undefined;
  const openedSessionId = openedSession?.sessionId;
  const openedThreadId = openedSession?.threadId;
  const openThread = useEffectEvent((session: { sessionId: string; threadId: string }) => continueIntoThread(session));
  useEffect(() => {
    if (openedSessionId && openedThreadId) openThread({ sessionId: openedSessionId, threadId: openedThreadId });
  }, [openedSessionId, openedThreadId]);

  // The started thread took over the route; this page stays mounted so its transcript does.
  if (!routedWorkItemId)
    return (
      <>
        {children}
        <SessionView emptyState={emptyThreadState} />
      </>
    );
  if (!factoryProjectId) return <CardDraftViewSkeleton />;
  const unconfiguredView = openedSession ? undefined : unconfigured?.(item);
  if (unconfiguredView) return unconfiguredView;

  return (
    <>
      {children}
      <SessionView
        start={openedSession ? { ...start, ready: false } : start}
        openingSession={Boolean(openedSession)}
        emptyState={<CardDraftEmptyState item={item} board={board} controls={controls} notices={notices} />}
      />
    </>
  );
}

/** Shown while the host reads the card. */
function CardDraftViewSkeleton() {
  return (
    <div className={draftPageClass} aria-busy="true">
      <Skeleton aria-label="Loading card" className="h-8 w-2/3" />
      <Skeleton shape="card" className="h-36 w-full" />
    </div>
  );
}

export interface CardDraftViewErrorProps {
  /** What reading the card failed with. */
  error: unknown;
  onRetry: () => void;
  /** Shown instead when the session expired (a 401), with the host's way to log in again. */
  sessionExpired?: ReactNode;
}

/** Shown when the host couldn't read the card. */
function CardDraftViewError({ error, onRetry, sessionExpired }: CardDraftViewErrorProps) {
  return (
    <div className={draftPageClass}>
      <LoadErrorState
        art="factory"
        title="Couldn’t load this card"
        resource="this card"
        error={error}
        onRetry={onRetry}
        sessionExpired={sessionExpired}
      />
    </div>
  );
}

/** Shown when the card was deleted. `backSlot` leads back to the board, as the host links it. */
function CardDraftViewNotFound({ backSlot }: { backSlot?: ReactNode }) {
  return (
    <div className={draftPageClass}>
      <EmptyState
        as="h2"
        layout="split"
        iconSlot={<EmptyStateArt name="factory" />}
        titleSlot="This card no longer exists"
        descriptionSlot="It was removed from the board."
        actionSlot={backSlot}
      />
    </div>
  );
}

CardDraftView.Skeleton = CardDraftViewSkeleton;
CardDraftView.Error = CardDraftViewError;
CardDraftView.NotFound = CardDraftViewNotFound;
