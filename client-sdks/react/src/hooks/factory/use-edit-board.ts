import type {
  BoardCatalogResponse,
  FactoryRequestError,
  ReplaceBoardBody,
  StoredBoardResponse,
} from '@mastra/client-js';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { boardEditMeta, withBoardEdits } from './pending-board-edits';
import type { BoardEdit, BoardLabelEdit } from './pending-board-edits';
import { storedBoardQueryOptions, useBoardCatalog, useCanEditBoards } from './use-boards';

export type { BoardEdit, BoardLabelEdit };

/**
 * Whether the caller may edit this board: the project lets them edit boards, and the catalog lists this one as
 * editable. The retired Review board is read-only, and a board not listed offers nothing. Servers older than
 * `editable` leave it out, and every board they serve can be edited. The server enforces it on every write.
 */
export function useCanEditBoard(factoryProjectId: string | undefined, boardKey: string): boolean {
  const canEditBoards = useCanEditBoards(factoryProjectId);
  const listed = useBoardCatalog(factoryProjectId).data?.find(board => board.id === boardKey);
  return canEditBoards && listed !== undefined && listed.editable !== false;
}

/**
 * Saves one change to a board at once, shown by `useBoardCatalog` while it saves. Each edit is made to the board as
 * last stored, one after the other wherever on the page they start, so two never race. When someone else saved the
 * board first, the edit is refused with `revision_mismatch` and the next one reads the board again.
 */
export function useEditBoardMutation(
  factoryProjectId: string | undefined,
  boardKey: string,
): UseMutationResult<StoredBoardResponse, Error, BoardEdit, unknown> {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  const boardQueryKey = factoryKeys.board(factoryProjectId, boardKey);
  const catalogQueryKey = factoryKeys.boardCatalog(factoryProjectId);
  const mutationKey = factoryKeys.boardWrite(factoryProjectId, boardKey);

  return useMutation<StoredBoardResponse, Error, BoardEdit>({
    mutationKey,
    meta: boardEditMeta(boardKey),
    // Mutations of one scope run one at a time.
    scope: { id: mutationKey.join('/') },
    mutationFn: async edit => {
      // Read here, not on mount: only someone making an edit needs the stored board and its revision.
      const { board, canEdit } = await queryClient.fetchQuery(storedBoardQueryOptions(factory, boardKey));
      // A queued edit goes out later: the board or the caller's rights may have changed since it was offered.
      if (!board.editable || canEdit === false) throw new Error(`${board.name} can't be edited`);
      return factory!.replaceBoard(boardKey, editedBoard(board, edit));
    },
    onSuccess: async (response, edit) => {
      // Reads sent before the save would answer the older board once they land: drop them.
      await Promise.all(
        [boardQueryKey, catalogQueryKey].map(queryKey => queryClient.cancelQueries({ queryKey, exact: true })),
      );
      queryClient.setQueryData(boardQueryKey, response);
      // Saved, the edit is no longer pending: the catalog holds it until it is read again.
      queryClient.setQueryData<BoardCatalogResponse>(
        catalogQueryKey,
        catalog => catalog && { ...catalog, boards: withBoardEdits(catalog.boards, [{ boardKey, edit }]) },
      );
    },
    onError: error => {
      if ((error as Partial<FactoryRequestError>).code === 'revision_mismatch') {
        void queryClient.invalidateQueries({ queryKey: boardQueryKey, exact: true });
      }
    },
    // The catalog serves the board to the rest of the app. Not awaited: the next edit doesn't need it.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: catalogQueryKey, exact: true });
    },
  });
}

function editedBoard(board: StoredBoardResponse['board'], { phase: phaseEdit, ...edit }: BoardEdit): ReplaceBoardBody {
  if (phaseEdit && !board.phases.some(phase => phase.key === phaseEdit.id)) {
    throw new Error(`${board.name} no longer has this phase`);
  }
  return {
    name: board.name,
    description: board.description,
    ...edit,
    phases: board.phases.map(phase => {
      if (phase.key !== phaseEdit?.id) return phase;
      const { id: _id, ...changes } = phaseEdit;
      // Off, a phase starts for no card: the rule for which ones goes too.
      return { ...phase, ...changes, ...(changes.autoStart === false ? { autoStartWhen: null } : undefined) };
    }),
    expectedRevision: board.revision ?? 0,
  };
}
