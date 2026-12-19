import { BUSY_CARD_MOVE_REFUSAL, phaseMayStartRun } from '@internal/factory-contract';
import type { BoardCatalogResponse, InstalledBoardInfo, InstalledPhaseInfo, WorkItem } from '@mastra/client-js';

import {
  CardStageBar as SharedCardStageBar,
  boardCardState,
  canMoveTo,
  installedPhaseName,
  useCardMoves,
} from '../index';
import type { CardStagePhase, PullRequestSubscription } from '../index';
import { phaseAgentName } from '../rules/phase-summary';
import { elapsedLabel } from '../session';
import type { CardControls } from './card-controls';
import { cardStages, enteredCurrentStageAt, stageBlockReason, stageDescription } from './card-stage-bar';
import type { StageStep } from './card-stage-bar';
import { toast } from '@/ds/components/Toaster';

const NO_SUBSCRIPTIONS: readonly PullRequestSubscription[] = [];

export function CardPanelStageBar({
  item,
  sessionItems,
  board,
  agents,
  controls: { data, actions },
  repository,
  subscriptions = NO_SUBSCRIPTIONS,
  openContext,
}: {
  item: WorkItem;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo;
  /** The catalog's agents, the default one first. A phase another agent runs names it; without them none does. */
  agents?: BoardCatalogResponse['agents'];
  /** Who holds the card, and the moves the host sends: `useCardControls` from `@mastra/react`. */
  controls: CardControls;
  /** The session's repository slug. */
  repository?: string;
  /** The pull requests the session's thread follows. */
  subscriptions?: readonly PullRequestSubscription[];
  openContext?: string;
}) {
  const { move } = useCardMoves({
    boards: data.boards,
    kind: board.id,
    items: sessionItems,
    transition: actions.transition,
    onFailure: message => toast.error(message),
  });
  const { owner } = boardCardState({
    decision: data.decisions.effectByItem.get(item.id),
    sessionHolds: data.sessionHeld.has(item.id),
  });
  const stages = cardStages(item, board);
  const enteredAt = stages?.current.kind === 'working' ? enteredCurrentStageAt(item, stages.current.id) : undefined;
  if (!stages) return null;

  const held = (phase: InstalledPhaseInfo) => !canMoveTo(owner.kind, phase.kind);
  const shared = (phase: InstalledPhaseInfo, blockedReason?: string): CardStagePhase => ({
    id: phase.id,
    name: installedPhaseName(phase),
    agent: phaseAgentName(phase, agents),
    kind: phase.kind,
    icon: phase.icon,
    description: stageDescription(board, item, phase, openContext, { repository, subscriptions }),
    ...(blockedReason === undefined ? {} : { blockedReason }),
    // The moves the server stops the card's run for: one into a phase that runs, or one that ends the card.
    confirmMove: phaseMayStartRun(phase.kind) || phase.kind === 'terminal',
  });
  const option = (phase: InstalledPhaseInfo) => shared(phase, held(phase) ? BUSY_CARD_MOVE_REFUSAL : undefined);
  const neighbour = (step: StageStep | undefined) =>
    step && shared(step.phase, stageBlockReason(step) ?? (held(step.phase) ? BUSY_CARD_MOVE_REFUSAL : undefined));

  return (
    <SharedCardStageBar
      current={shared(stages.current)}
      track={stages.track.map(option)}
      stop={stages.stop.map(option)}
      previous={neighbour(stages.previous)}
      next={neighbour(stages.next)}
      enteredAt={enteredAt}
      moving={data.evaluatingStages.has(item.id)}
      elapsed={elapsedLabel}
      onMove={stage => move(item.id, stage)}
    />
  );
}
