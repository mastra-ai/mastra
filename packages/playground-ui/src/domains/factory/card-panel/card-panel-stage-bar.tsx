import { BUSY_CARD_MOVE_REFUSAL } from '@internal/factory-contract';
import type { InstalledBoardInfo, InstalledPhaseInfo, WorkItem } from '@mastra/client-js';
import {
  useBoardCatalog,
  useCardSessions,
  useItemDecisions,
  useTransitionWorkItemMutation,
} from '@mastra/react/hooks/factory';

import {
  CardStageBar as SharedCardStageBar,
  boardCardState,
  canMoveTo,
  installedPhaseName,
  phaseIconKind,
  useCardMoves,
} from '..';
import type { CardStagePhase, PullRequestSubscription } from '..';
import { elapsedLabel } from '../session';
import { cardStages, enteredCurrentStageAt, stageBlockReason, stageDescription } from './card-stage-bar';
import type { StageStep } from './card-stage-bar';
import { toast } from '@/ds/components/Toaster';

const NO_BOARDS: readonly InstalledBoardInfo[] = [];

export function CardPanelStageBar({
  item,
  sessionItems,
  board,
  factoryProjectId,
  currentUserId,
  repository,
  subscriptions,
  openContext,
}: {
  item: WorkItem;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo;
  factoryProjectId: string;
  currentUserId: string | undefined;
  /** The session's repository slug. */
  repository: string | undefined;
  subscriptions: readonly PullRequestSubscription[];
  openContext?: string;
}) {
  const { effectByItem } = useItemDecisions(factoryProjectId);
  const catalog = useBoardCatalog(factoryProjectId);
  const transition = useTransitionWorkItemMutation(factoryProjectId, currentUserId);
  const { move } = useCardMoves({
    boards: catalog.data ?? NO_BOARDS,
    kind: board.id,
    items: sessionItems,
    transition: transition.mutateAsync,
    onFailure: message => toast.error(message),
  });
  const cardSessions = useCardSessions(factoryProjectId);
  const sessionHolds = cardSessions.current && cardSessions.held.has(item.id);
  const { owner } = boardCardState({ decision: effectByItem.get(item.id), sessionHolds });
  const stages = cardStages(item, board);
  const enteredAt = stages?.current.kind === 'working' ? enteredCurrentStageAt(item, stages.current.id) : undefined;
  if (!stages) return null;

  const held = (phase: InstalledPhaseInfo) => !canMoveTo(owner.kind, phase.kind);
  const shared = (phase: InstalledPhaseInfo, blockedReason?: string): CardStagePhase => ({
    id: phase.id,
    name: installedPhaseName(phase),
    kind: phaseIconKind(board.id, phase.kind),
    description: stageDescription(board, item, phase, openContext, { repository, subscriptions }),
    ...(blockedReason === undefined ? {} : { blockedReason }),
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
      moving={transition.pendingTransitions.some(pending => pending.itemId === item.id)}
      elapsed={elapsedLabel}
      onMove={stage => move(item.id, stage)}
    />
  );
}
