import { DEFAULT_BOARD_ID } from '@internal/factory-contract';
import type { CreateBoardBody, InstalledBoardInfo, StoredBoardResponse } from '@mastra/client-js';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useFactory } from './context';
import { useCreateBoardMutation } from './use-board-settings';
import { storedBoardQueryOptions, useBoardCatalog, useIntakeRoutesQuery } from './use-boards';

/** What a new board copies from another: its description and phases. */
export type NewBoardStart = { description: string | null; phases: StoredBoardResponse['board']['phases'] };

/**
 * What the New board form reads and writes, through the Factory client of the host around it. `access`
 * is the intake routes read, whose `canEdit` says whether this person may create boards: the host picks
 * what a pending or failed answer shows.
 */
export function useNewBoard(factoryProjectId: string) {
  const access = useIntakeRoutesQuery(factoryProjectId);
  const catalog = useBoardCatalog(factoryProjectId);
  const { mutateAsync } = useCreateBoardMutation(factoryProjectId);
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  // Work first: the board most new ones copy.
  const boards = useMemo<InstalledBoardInfo[]>(() => {
    const all = catalog.data ?? [];
    return [
      ...all.filter(board => board.id === DEFAULT_BOARD_ID),
      ...all.filter(board => board.id !== DEFAULT_BOARD_ID),
    ];
  }, [catalog.data]);
  const readBoard = useCallback(
    async (boardId: string): Promise<NewBoardStart> => {
      const { board } = await queryClient.fetchQuery(storedBoardQueryOptions(factory, boardId));
      return { description: board.description ?? null, phases: board.phases };
    },
    [factory, queryClient],
  );
  const create = useCallback(async (body: CreateBoardBody) => (await mutateAsync(body)).board.key, [mutateAsync]);
  return { access, boards, readBoard, create };
}
