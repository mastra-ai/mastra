import type { IntakeOrderResponse } from '@mastra/client-js';
import { useState } from 'react';

import { toast } from '@/ds/components/Toaster';
import { usePendingAction } from '@/hooks/use-pending-action';

/**
 * The project's intake order with any unsaved reordering on top, and saving it through the host's `onSave`. A board
 * added or removed meanwhile makes the draft stale: the saved order shows again.
 */
export function useOrderDraft(order: IntakeOrderResponse, onSave: (boardKeys: string[]) => Promise<unknown>) {
  const [kept, setDraft] = useState<string[]>();
  const save = usePendingAction(onSave, {
    onError: error => toast.error(error instanceof Error ? error.message : 'The intake order didn’t save.'),
  });

  const saved = order.boards.map(board => board.boardKey);
  const draft = kept && sameBoards(kept, saved) ? kept : undefined;
  const shown = draft ?? saved;
  const sortable = order.canEdit && shown.length > 1;

  const move = (from: number, to: number) => {
    const next = [...shown];
    const [key] = next.splice(from, 1);
    if (key === undefined) return;
    next.splice(to, 0, key);
    setDraft(next);
  };
  const onSaveOrder = async () => {
    if (await save.run(shown)) {
      setDraft(undefined);
      toast.success('Intake order saved.');
    }
  };

  return {
    saved,
    /** The order on screen: the draft, else the saved one. */
    shown,
    changed: draft !== undefined && draft.some((key, index) => key !== saved[index]),
    /** The caller may change the order and there is more than one board. */
    sortable,
    /** Sortable and not mid-save. */
    movable: sortable && !save.isRunning,
    saving: save.isRunning,
    move,
    save: () => void onSaveOrder(),
    discard: () => setDraft(undefined),
  };
}

function sameBoards(draft: readonly string[], saved: readonly string[]): boolean {
  const keys = new Set(saved);
  return draft.length === saved.length && draft.every(key => keys.has(key));
}
