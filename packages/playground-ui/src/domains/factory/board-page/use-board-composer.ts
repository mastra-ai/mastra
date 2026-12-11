import type { InstalledBoardInfo, TransitionOutcome, WorkItem } from '@mastra/client-js';

import { useEffect, useRef, useState } from 'react';
import type { BoardStageId } from '../board';
import { itemBoard } from '../card';
import type { CardTransition } from './use-card-moves';

/** How the composer files a card, through the host's writes. */
export interface BoardComposerWrites {
  /** Files a hand-made card on the board's initial phase. */
  createItem: (card: { title: string; board: string }) => Promise<WorkItem>;
  /** Renames a card the composer already filed. */
  updateItem: (id: string, patch: { title: string }) => Promise<WorkItem>;
  /** Moves the new card to the lane it was filed from. */
  transition: (move: CardTransition) => Promise<TransitionOutcome>;
}

/** The inline "new card" composer: which lane owns it, where focus returns, and what a submit files. */
export function useBoardComposer(
  board: InstalledBoardInfo,
  { createItem, updateItem, transition }: BoardComposerWrites,
) {
  const [stage, setStage] = useState<BoardStageId>();
  const triggerRefs = useRef(new Map<BoardStageId, HTMLButtonElement>());
  const pendingItemRef = useRef<{ stage: BoardStageId; title: string; item: WorkItem } | undefined>(undefined);
  const closedStageRef = useRef<BoardStageId | undefined>(undefined);

  useEffect(() => {
    const closedStage = closedStageRef.current;
    if (stage !== undefined || closedStage === undefined) return;
    closedStageRef.current = undefined;
    triggerRefs.current.get(closedStage)?.focus();
  }, [stage]);

  /**
   * Submits are re-entrant: a rejected transition keeps the composer open, so a
   * retry must update the card it already created instead of filing a duplicate.
   */
  const submit = async (forStage: BoardStageId, title: string) => {
    const pendingItem = pendingItemRef.current?.stage === forStage ? pendingItemRef.current : undefined;
    let item: WorkItem;
    if (pendingItem === undefined) {
      item = await createItem({ title, board: board.id });
      pendingItemRef.current = { stage: forStage, title, item };
    } else if (pendingItem.title !== title) {
      item = await updateItem(pendingItem.item.id, { title });
      pendingItemRef.current = { stage: forStage, title, item };
    } else {
      item = pendingItem.item;
    }
    if (forStage !== board.initialPhase) {
      const result = await transition({
        item,
        board: itemBoard(item),
        stage: forStage,
        cause: 'manual_creation',
      });
      if (result.status === 'rejected') throw new Error(result.reason);
    }
    pendingItemRef.current = undefined;
  };

  return {
    stage,
    open: setStage,
    close: (closing: BoardStageId) => {
      if (pendingItemRef.current?.stage === closing) pendingItemRef.current = undefined;
      closedStageRef.current = closing;
      setStage(current => (current === closing ? undefined : current));
    },
    registerTrigger: (forStage: BoardStageId) => (element: HTMLButtonElement | null) => {
      if (element) triggerRefs.current.set(forStage, element);
      else triggerRefs.current.delete(forStage);
    },
    submit,
  };
}
