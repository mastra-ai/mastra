import { cardContextSessions, phaseContext } from '@internal/factory-contract';
import type { CardContextSession, WorkItem, WorkItemSessionRef } from '@internal/factory-contract';
import type { InstalledBoardInfo, PullRequestSubscription } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { phaseLookOf } from '../card/board-flow';
import { currentItemStage, phaseLabel } from '../card/board-stages';
import type { CardControls } from '../card-panel/card-controls';
import type { CardWorkspaceSlot } from '../card-panel/card-panel-host';
import { CardPanelStageBar } from '../card-panel/card-panel-stage-bar';
import { NO_SESSION_CARD } from '../card-panel/session-card-context';
import type { SessionCardState } from '../card-panel/session-card-context';
import { phaseAgentName } from '../rules/phase-summary';
import { CardStageSummary } from '../session/card-stage-bar';
import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import type { SessionFrameSlots } from './session-frame';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRight } from '@/ds/icons/central/IconArrowRight';

/** One of the sessions a card holds, one per context it ran in. */
export type CardSession = CardContextSession<WorkItemSessionRef>;

export interface CardSessionFrameOptions {
  /** The card the open thread works on, from `useSessionCard`. Leave it out where sessions have no cards. */
  sessionCard?: SessionCardState;
  /** The open session's workspace; the side panel shows only for a session that has one. */
  workspacePath?: string;
  /**
   * Why the card's stage can't be moved, e.g. "Couldn't load the factory": the header then shows the stage
   * with this note instead of the stage bar.
   */
  stageNote?: string;
  /** Who holds the card, and the moves the host sends: `useCardControls` from `@mastra/react`. Without it the header shows no stage bar. */
  controls?: CardControls;
  /** The open session's repository slug and the pull requests its thread follows, for the stage bar's descriptions. */
  pullRequests?: { repository: string | undefined; subscriptions: readonly PullRequestSubscription[] };
  /**
   * The open session's own title, shown in the header while its thread has no card, in place of the session's agent
   * (`SessionHost.agentName`). Leave it out while the host reads the card.
   */
  sessionTitle?: string;
  /** The side panel's heading: `SessionPanelSubject`, or its `Skeleton` while the host reads. */
  panelSubject?: (lead: ReactNode) => ReactNode;
  /** The side panel's body: `SessionPanelOverview`, or its `Skeleton` while the host reads. */
  panelOverview?: (workspace: CardWorkspaceSlot | undefined) => ReactNode;
  /** A menu switching between the card's sessions; the frame adds a link to the one at work. */
  contextMenu?: (sessions: readonly CardSession[], openSessionId: string) => ReactNode;
  /** The title menu of a session whose card holds no other, e.g. sharing it. */
  sessionMenu?: ReactNode;
}

interface OpenSessionContext {
  context: string;
  label: string;
  /** Every session the card holds, one per context. */
  sessions: CardSession[];
  workingSession?: CardSession;
}

function openSessionContext(
  item: WorkItem,
  board: InstalledBoardInfo | undefined,
  sessionId: string,
  threadId: string,
): OpenSessionContext | undefined {
  const stage = currentItemStage(item, board);
  if (stage === undefined) return undefined;
  const phases = board?.phases;
  const sessions = cardContextSessions(item, phases, stage);
  const entry = sessions.find(
    candidate => candidate.ref.sessionId === sessionId && candidate.ref.threadId === threadId,
  );
  if (!entry) return undefined;
  const open = { context: entry.context, label: entry.label, sessions };
  const currentPhase = phases?.find(phase => phase.id === stage);
  // A context no phase runs in (self-review's `review`, legacy `plan`) is not
  // one the card moves out of, so the card being elsewhere says nothing.
  const phaseRunsHere = phases?.some(phase => phaseContext(phase) === entry.context);
  if (entry.current || !phaseRunsHere || !currentPhase || phaseContext(currentPhase) === undefined) return open;
  return { ...open, workingSession: sessions.find(candidate => candidate.current) };
}

/**
 * The header and panel of an open thread: its card's stage bar and the card, else the session's own. The title
 * names the session's agent when the host does (`SessionHost.agentName`): after the card's "<context> session",
 * or on its own where the thread has no other title.
 */
export function useCardSessionFrame({
  sessionCard = NO_SESSION_CARD,
  workspacePath,
  stageNote,
  controls,
  pullRequests,
  sessionTitle,
  panelSubject,
  panelOverview,
  contextMenu,
  sessionMenu,
}: CardSessionFrameOptions = {}): SessionFrameSlots {
  const { sessionId, threadId, links, LinkComponent, agentName } = useSessionHost();
  const { item, sessionItems, board, boards, agents } = sessionCard;

  const openContext = item && sessionId && threadId ? openSessionContext(item, board, sessionId, threadId) : undefined;
  const switchable = openContext && openContext.sessions.length > 1 ? openContext : undefined;
  const contextTitle = switchable && `${switchable.label} session`;
  const title = item ? withAgent(contextTitle, agentName) : sessionTitle || agentName;
  const note = (boards !== undefined && board === undefined ? 'Board not installed' : undefined) ?? stageNote;
  const stage = item && currentItemStage(item, board);
  const stagePhase = stage === undefined ? undefined : board?.phases.find(phase => phase.id === stage);

  return {
    panel:
      workspacePath && panelSubject && panelOverview ? { subject: panelSubject, overview: panelOverview } : undefined,
    title,
    titleMenu:
      switchable && sessionId ? (
        <>
          {contextMenu?.(switchable.sessions, sessionId)}
          {switchable.workingSession ? (
            <Button
              iconEnd={<IconArrowRight />}
              variant="ghost"
              size="sm"
              className="shrink-0"
              aria-label={`Go to ${switchable.workingSession.label} session`}
              render={<LinkComponent href={links.thread(switchable.workingSession.ref)} />}
            >
              {switchable.workingSession.label}
            </Button>
          ) : null}
        </>
      ) : (
        sessionMenu
      ),
    headerCenter:
      item && board && controls && stageNote === undefined ? (
        <CardPanelStageBar
          item={item}
          sessionItems={sessionItems}
          board={board}
          agents={agents}
          controls={controls}
          repository={pullRequests?.repository}
          subscriptions={pullRequests?.subscriptions}
          openContext={openContext?.context}
        />
      ) : stage !== undefined && note ? (
        <CardStageSummary
          phase={{
            id: stage,
            name: phaseLabel(board, stage),
            agent: stagePhase && phaseAgentName(stagePhase, agents),
            ...phaseLookOf(board, stage),
          }}
          note={note}
        />
      ) : undefined,
  };
}

/** The card's session title ("Build session"), then the session's agent, muted. Either alone when the other is missing. */
function withAgent(title: string | undefined, agentName: string | undefined): ReactNode {
  if (!title || !agentName) return title || agentName;
  return (
    <span className="flex min-w-0 gap-1.5">
      <span className="truncate">{title}</span>
      {/* The gap lays the two out; the space keeps them two words for a screen reader. */}{' '}
      <Txt as="span" variant="label" tone="muted" truncate>
        {agentName}
      </Txt>
    </span>
  );
}
