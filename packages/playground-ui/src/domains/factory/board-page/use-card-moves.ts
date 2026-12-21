import type { TransitionOutcome, WorkItem } from '@mastra/client-js';

import { useRef, useState } from 'react';
import type { DragPayload } from '../board';
import { boardLoop, boardOf, itemBoard, pullRequestMayEnter } from '../card';
import type { BoardInfo } from '../card';
import type { BoardKind, BoardStageId } from '../index';

/** A card's move as the host sends it: to `stage` of `board`, for `cause`. */
export interface CardTransition {
  item: WorkItem;
  board: string;
  stage: string;
  cause?: string;
  /** Asks the server to run the card's current phase again. */
  reenter?: boolean;
}

interface MoveOptions {
  reenter?: true;
  /** What the server records as the reason for the move; a drag says so, a card button does not. */
  cause?: string;
}

/**
 * The moves a person makes on the cards the caller holds: gated by each card's board, sent through
 * the host's `transition`, and why the server refused one, per card.
 */
export function useCardMoves({
  boards,
  kind,
  items: all,
  transition,
  onFailure,
}: {
  /** The catalog's boards: a card's board decides where it may go. */
  boards: readonly BoardInfo[];
  kind: BoardKind;
  /** The cards to act on: the ones the caller shows, and the ones holding a session. */
  items: readonly WorkItem[];
  /** Sends a move; answers how the server took it. */
  transition: (move: CardTransition) => Promise<TransitionOutcome>;
  /** Where a failure goes when no card is on screen to carry it, e.g. the search palette. */
  onFailure?: (message: string) => void;
}) {
  const [transitionReasons, setTransitionReasons] = useState<Record<string, string>>({});
  const movingRef = useRef<Set<string>>(new Set());

  const requestTransition = (
    item: WorkItem,
    toBoard: string,
    toStage: string,
    options: MoveOptions = {},
    onSettled?: () => void,
  ) => {
    setTransitionReasons(current => {
      if (!(item.id in current)) return current;
      const next = { ...current };
      delete next[item.id];
      return next;
    });
    const refused = (reason: string) => {
      setTransitionReasons(current => ({ ...current, [item.id]: reason }));
      onFailure?.(reason);
    };
    void transition({
      item,
      board: toBoard,
      stage: toStage,
      cause: options.cause ?? 'card_action',
      ...(options.reenter || (item.stages.length === 1 && item.stages[0] === toStage) ? { reenter: true } : {}),
    })
      .then(result => {
        if (result.status === 'rejected') refused(result.reason);
      })
      .catch(error => refused(error instanceof Error ? error.message : 'The transition could not be evaluated.'))
      .finally(onSettled);
  };

  const move = (id: string, toStage: string, options: MoveOptions = {}) => {
    const item = all.find(candidate => candidate.id === id);
    // Held in a ref, not in state: two clicks can land in the same render and otherwise queue the same move twice.
    if (!item || movingRef.current.has(id)) return;
    const definition = boardOf(boards, item);
    if (!pullRequestMayEnter(definition, item, toStage)) return;
    // Only a board without a pull request loop is held to its declared moves here; the server judges the rest.
    const reentersHeldPhase = options.reenter === true && item.stages.includes(toStage);
    if (!reentersHeldPhase && boardLoop(definition) === undefined) {
      const phase = definition?.phases.find(candidate => item.stages.includes(candidate.id));
      if (!phase || (phase.id !== toStage && !phase.transitions.some(target => target.to === toStage))) return;
    }
    movingRef.current.add(id);
    requestTransition(item, itemBoard(item), toStage, options, () => movingRef.current.delete(id));
  };

  /** Moves a card to a phase on another board; the server keeps its id, history, and sessions. */
  const moveToBoard = (id: string, toBoard: string, toStage: string) => {
    const item = all.find(candidate => candidate.id === id);
    if (!item || movingRef.current.has(id)) return;
    if (itemBoard(item) === toBoard) return move(id, toStage);
    // No declared-move gate here: the destination board's rules are the server's to judge.
    movingRef.current.add(id);
    requestTransition(item, toBoard, toStage, { cause: 'move_to_board' }, () => movingRef.current.delete(id));
  };

  const handleDrop = (payload: DragPayload, toStage: BoardStageId, cause = 'board_drag') => {
    const item = all.find(candidate => candidate.id === payload.id);
    if (!item || itemBoard(item) !== kind || payload.fromStage === toStage) return;
    move(payload.id, toStage, { cause });
  };

  return { transitionReasons, move, moveToBoard, handleDrop };
}
