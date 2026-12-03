import type { CreateBoardBody, InstalledBoardInfo } from '@mastra/client-js';
import {
  storedBoardQueryOptions,
  useBoardCatalog,
  useCreateBoardMutation,
  useFactory,
  useIntakeRoutesQuery,
} from '@mastra/react/hooks/factory';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { orderedBoards } from '../board/ordered-boards';
import { draftOf } from '../rules/board-draft';
import type { BoardDraft } from '../rules/board-draft';

/** What a new board starts with besides its name and key. */
export type NewBoardStart = Pick<BoardDraft, 'description' | 'phases'>;

/** What the New board form reads and writes. */
export interface NewBoardData {
  /**
   * Whether this person may create boards, from the intake routes. `canEdit` stays unset while the read is pending
   * or when it failed: each host decides what an unknown answer shows.
   */
  access: { isPending: boolean; canEdit: boolean | undefined };
  /** The boards a new one can copy, Work first. */
  boards: InstalledBoardInfo[];
  /** Reads a board's description and phases, to start a new board from them. */
  readBoard: (boardId: string) => Promise<NewBoardStart>;
  /** Creates the board and answers its key; rejects with the server's `FactoryRequestError`. */
  create: (body: CreateBoardBody) => Promise<string>;
}

/** The New board form's data, read through the Factory client of the host around it. */
export function useNewBoard(factoryProjectId: string): NewBoardData {
  const access = useIntakeRoutesQuery(factoryProjectId);
  const catalog = useBoardCatalog(factoryProjectId);
  const { mutateAsync } = useCreateBoardMutation(factoryProjectId);
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  const boards = useMemo(() => orderedBoards(catalog.data ?? []), [catalog.data]);
  const readBoard = useCallback(
    async (boardId: string) => draftOf((await queryClient.fetchQuery(storedBoardQueryOptions(factory, boardId))).board),
    [factory, queryClient],
  );
  const create = useCallback(async (body: CreateBoardBody) => (await mutateAsync(body)).board.key, [mutateAsync]);
  return { access: { isPending: access.isPending, canEdit: access.data?.canEdit }, boards, readBoard, create };
}
