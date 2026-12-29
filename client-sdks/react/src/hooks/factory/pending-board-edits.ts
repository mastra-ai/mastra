import type { InstalledBoardInfo, InstalledPhaseInfo, ReplaceBoardBody } from '@mastra/client-js';
import { useMutationState } from '@tanstack/react-query';

import { factoryKeys } from './keys';

/** A phase as a board stores it. */
type StoredPhase = ReplaceBoardBody['phases'][number];

/** A new name or icon for a board or a phase; what is left out stays. A `null` icon goes back to the default. */
export interface BoardLabelEdit {
  name?: string;
  icon?: StoredPhase['icon'];
}

/** A change made to a board outside its settings, one thing at a time: to the board itself, or to one phase. */
export interface BoardEdit extends BoardLabelEdit {
  phase?: BoardLabelEdit & { id: string; autoStart?: boolean };
}

interface PendingBoardEdit {
  boardKey: string;
  edit: BoardEdit;
}

/** Marks a mutation as the edit of one board, among the other writes (a whole save, a delete) of the same key. */
export function boardEditMeta(boardKey: string) {
  return { editedBoard: boardKey };
}

/**
 * The edits of the project's boards still on their way, oldest first. The catalog shows them over what the server
 * last answered, so a refused edit leaves nothing to undo and a read that lands meanwhile hides none of them.
 */
export function usePendingBoardEdits(factoryProjectId: string | undefined): PendingBoardEdit[] {
  return useMutationState({
    filters: { mutationKey: factoryKeys.boardWrites(factoryProjectId), status: 'pending' },
    select: ({ meta, state }) =>
      typeof meta?.editedBoard === 'string'
        ? { boardKey: meta.editedBoard, edit: state.variables as BoardEdit }
        : undefined,
  }).filter(pending => pending !== undefined);
}

/** The catalog's boards as the edits leave them. */
export function withBoardEdits(boards: InstalledBoardInfo[], edits: PendingBoardEdit[]): InstalledBoardInfo[] {
  return edits.reduce(
    (current, { boardKey, edit }) =>
      current.map(board => (board.id === boardKey ? editedCatalogBoard(board, edit) : board)),
    boards,
  );
}

function editedCatalogBoard(board: InstalledBoardInfo, { phase: phaseEdit, ...edit }: BoardEdit): InstalledBoardInfo {
  return {
    ...board,
    ...catalogLabel(edit),
    phases: board.phases.map((phase): InstalledPhaseInfo => {
      if (phase.id !== phaseEdit?.id) return phase;
      return {
        ...phase,
        ...catalogLabel(phaseEdit),
        autoStart: phaseEdit.autoStart ?? phase.autoStart,
        // Off, a phase starts for no card: the rule for which ones goes too, as in the save.
        autoStartWhen: phaseEdit.autoStart === false ? undefined : phase.autoStartWhen,
      };
    }),
  };
}

/** The catalog names things twice, `title` being the older field, and leaves out an icon that is unset. */
function catalogLabel({ name, icon }: BoardLabelEdit) {
  return {
    ...(name === undefined ? undefined : { name, title: name }),
    ...(icon === undefined ? undefined : { icon: icon ?? undefined }),
  };
}
