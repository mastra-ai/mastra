import type {
  BoardCatalogResponse,
  FactoryRequestError,
  InstalledBoardInfo,
  InstalledPhaseInfo,
  ReplaceBoardBody,
  StoredBoardResponse,
} from '@mastra/client-js';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { storedBoardQueryOptions, useBoardCatalog, useCanEditBoards } from './use-boards';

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
 * Saves one change to a board at once, shown while it saves. Each edit is made to the board as last stored, one after
 * the other wherever on the page they start, so two never race. When someone else saved the board first, the edit is
 * refused with `revision_mismatch` and the next one reads the board again.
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

  return useMutation<StoredBoardResponse, Error, BoardEdit, BoardCatalogResponse | undefined>({
    mutationKey,
    // Mutations of one scope run one at a time.
    scope: { id: mutationKey.join('/') },
    mutationFn: async edit => {
      // Read here, not on mount: only someone making an edit needs the stored board and its revision.
      const { board, canEdit } = await queryClient.fetchQuery(storedBoardQueryOptions(factory, boardKey));
      // A queued edit goes out later: the board or the caller's rights may have changed since it was offered.
      if (!board.editable || canEdit === false) throw new Error(`${board.name} can't be edited`);
      return factory!.replaceBoard(boardKey, editedBoard(board, edit));
    },
    onMutate: async edit => {
      // A catalog read sent before the edit would put the old value back once it lands.
      await queryClient.cancelQueries({ queryKey: catalogQueryKey, exact: true });
      const before = queryClient.getQueryData<BoardCatalogResponse>(catalogQueryKey);
      if (!before) return undefined;
      queryClient.setQueryData<BoardCatalogResponse>(catalogQueryKey, {
        ...before,
        boards: before.boards.map(board => (board.id === boardKey ? editedCatalogBoard(board, edit) : board)),
      });
      return before;
    },
    onSuccess: async response => {
      // A read sent before the save would answer the older revision once it lands: drop it.
      await queryClient.cancelQueries({ queryKey: boardQueryKey, exact: true });
      queryClient.setQueryData(boardQueryKey, response);
    },
    onError: (error, _edit, before) => {
      queryClient.setQueryData(catalogQueryKey, before);
      if ((error as Partial<FactoryRequestError>).code === 'revision_mismatch') {
        void queryClient.invalidateQueries({ queryKey: boardQueryKey, exact: true });
      }
    },
    // The catalog serves the board to the rest of the app. While another edit waits, that one's end refreshes it, so
    // this read doesn't undo what it shows.
    onSettled: () =>
      queryClient.isMutating({ mutationKey }) > 1
        ? undefined
        : queryClient.invalidateQueries({ queryKey: catalogQueryKey, exact: true }),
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

/** The catalog's board as the edit leaves it, until the server answers it. */
function editedCatalogBoard(board: InstalledBoardInfo, { phase: phaseEdit, ...edit }: BoardEdit): InstalledBoardInfo {
  return {
    ...board,
    ...catalogLabel(edit),
    phases: board.phases.map(
      (phase): InstalledPhaseInfo =>
        phase.id === phaseEdit?.id
          ? { ...phase, ...catalogLabel(phaseEdit), autoStart: phaseEdit.autoStart ?? phase.autoStart }
          : phase,
    ),
  };
}

/** The catalog names things twice, `title` being the older field, and leaves out an icon that is unset. */
function catalogLabel({ name, icon }: BoardLabelEdit) {
  return {
    ...(name === undefined ? undefined : { name, title: name }),
    ...(icon === undefined ? undefined : { icon: icon ?? undefined }),
  };
}
