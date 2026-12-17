import type { SessionRowStatus, WorkItem, FactoryDecisionSummary, InstalledBoardInfo } from '@mastra/client-js';

import { boardCardState } from './board-card-state';
import { boardLoop } from './board-flow';
import {
  awaitsTriageDecision,
  cardActions,
  cardMoves,
  cardPrimaryAction,
  resumeStage,
  retryButton,
} from './card-primary-action';
import type { BoardStageId } from './stages';
import { movingCardStatus, nextBoardPhase, primaryCardMove, proposedCardRun } from './work-item-card-presentation';

interface CardControlsInput {
  item: WorkItem;
  definition: InstalledBoardInfo | undefined;
  columnStage: BoardStageId;
  /** Destination stage of an in-flight transition; undefined = not moving. */
  evaluatingStage?: string;
  transitionReason?: string;
  decision?: FactoryDecisionSummary;
  /** The decision's place in the run queue while it waits for a run slot. */
  queuePosition?: number;
  /** Run a rule wants to start on this card, waiting for someone to release it. */
  proposal?: FactoryDecisionSummary;
  approvingDecisionId?: string;
  retryingDecisionId?: string;
  /** The card's marker: the status its row in the sidebar shows. */
  sessionStatus?: SessionRowStatus;
  /** One of the card's sessions is coming up, running, or parked on a person. */
  sessionHolds?: boolean;
  /** Why the card's board run gave up on it, when it did. */
  attentionReason?: string;
  interrupted?: boolean;
  onApproveProposal: (decisionId: string) => void;
  onRetryDecision: (decisionId: string) => void;
  onMove: (toStage: string, options?: { reenter: true }) => void;
}

/** What a card says about itself and the buttons it offers, wherever it renders. */
export function cardControls({
  item,
  definition,
  columnStage,
  evaluatingStage,
  transitionReason,
  decision,
  queuePosition,
  proposal,
  approvingDecisionId,
  retryingDecisionId,
  sessionStatus,
  sessionHolds,
  attentionReason,
  interrupted,
  onApproveProposal,
  onRetryDecision,
  onMove,
}: CardControlsInput) {
  // A board without a pull request loop advances cards through its own phases instead.
  const custom = boardLoop(definition) === undefined;
  const sessions = item.sessions;
  const moves = cardMoves(item, columnStage, definition);
  const primaryMove = primaryCardMove(moves, columnStage, { sessions, stageHistory: item.stageHistory });
  const proposedRun = proposedCardRun(proposal, custom, definition, moves, primaryMove);
  const state = boardCardState({
    proposal: proposedRun,
    moving: movingCardStatus(evaluatingStage, definition),
    preparing: proposal !== undefined && approvingDecisionId === proposal.id ? 'Starting…' : undefined,
    retryRequested: decision !== undefined && retryingDecisionId === decision.id,
    decision,
    queuePosition,
    transitionReason,
    sessionStatus,
    sessionHolds,
    held: awaitsTriageDecision(item, columnStage, definition),
    attentionReason,
  });
  // A failed run the person can retry as it is keeps its own Retry; any other phase run the board stopped
  // retrying may run again, whatever made the board give up.
  const retryPhase =
    interrupted &&
    state.status.kind !== 'waiting' &&
    state.owner.kind === 'free' &&
    !(decision?.status === 'failed' && decision.canRetry);
  if (retryPhase && transitionReason === undefined) {
    state.status = {
      kind: 'error',
      label: attentionReason ?? 'Factory stopped retrying this run',
      ...(state.status.kind === 'error' && state.status.detail ? { detail: state.status.detail } : {}),
    };
  }
  const { status } = state;
  const run = cardPrimaryAction({
    item,
    board: definition,
    columnStage,
    move: primaryMove,
    resumeStage: resumeStage(columnStage, { sessions, stageHistory: item.stageHistory }, definition),
    nextPhase: custom ? nextBoardPhase(definition, columnStage) : undefined,
    waiting: status.kind === 'waiting' ? status : undefined,
    onApproveProposal,
    onMove,
  });
  // A held card's decision, like a parked suggestion, is the person's to
  // release, so it stays on the card beside a finished triage session.
  const actions = cardActions({
    state,
    retry: retryPhase
      ? { label: 'Retry', ariaLabel: 'Run this phase again', start: () => onMove(columnStage, { reenter: true }) }
      : retryButton({
          decisionId: status.kind === 'error' ? status.retryDecisionId : undefined,
          onRetry: onRetryDecision,
        }),
    run,
  });
  return { moves, proposedRunLabel: proposedRun?.label, state, actions };
}
