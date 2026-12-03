import type { Factory } from '@mastra/client-js';
import {
  boardCatalogQueryOptions,
  boardPhasesQueryOptions,
  intakeRoutesQueryOptions,
  recentAuditEventsQueryOptions,
  runQueueQueryOptions,
  sessionActivityQueryOptions,
  workItemFilterOptionsQueryOptions,
} from '@mastra/react/hooks/factory';
import { noop } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import type { BoardKind } from '../card';
import { boardFiltersFromParams } from './board-filters';
import { boardPhasesRequest } from './board-phases-request';
import { BOARD_VIEW_QUERY } from './board-saved-views';
import { BOARD_SORT_QUERY, DEFAULT_BOARD_SORT, isBoardSort } from './board-sort';
import { boardDecisionsQueryOptions } from './use-board-decisions';
import { BOARD_SEARCH_QUERY } from './use-board-view';

/** The board's recent activity: who filed and moved its cards, with a profile for each of `actorIds`. */
export function boardActivityQueryOptions(factory: Factory | undefined, board: BoardKind, actorIds: readonly string[]) {
  return recentAuditEventsQueryOptions(factory, `board-${board}-activity`, 200, actorIds);
}

/**
 * Sends the reads `BoardContent` opens with, under the keys it reads them by. A host that knows the
 * board from its URL calls this before the board catalog answers, so the board's reads leave with
 * the catalog rather than once `BoardContent` mounts behind it.
 */
export function prefetchBoardContent(
  queryClient: QueryClient,
  factory: Factory,
  { board, searchParams }: { board: BoardKind; searchParams: URLSearchParams },
): void {
  // A saved view keeps its filters in the browser's storage, so the board asks for that one itself.
  if (!searchParams.has(BOARD_VIEW_QUERY)) {
    const sort = searchParams.get(BOARD_SORT_QUERY);
    const view = boardPhasesRequest({
      board,
      sort: sort && isBoardSort(sort) ? sort : DEFAULT_BOARD_SORT,
      search: searchParams.get(BOARD_SEARCH_QUERY) ?? '',
      // Whether the board reviews pull requests is the catalog's to say. Read as if it does: on a board
      // that reviews none, a reviewer filter in the URL makes the board ask for a view of its own.
      filters: boardFiltersFromParams(searchParams, true),
      windows: {},
      item: searchParams.get('item') ?? undefined,
    });
    void queryClient.prefetchQuery(boardPhasesQueryOptions(factory, view));
  }
  void queryClient.prefetchQuery(boardCatalogQueryOptions(factory));
  void queryClient.prefetchQuery(boardDecisionsQueryOptions(factory));
  void queryClient.prefetchQuery(runQueueQueryOptions(factory));
  void queryClient.prefetchQuery(sessionActivityQueryOptions(factory));
  void queryClient.prefetchQuery(intakeRoutesQueryOptions(factory));
  // The activity names everyone the filters offer: it leaves as they answer, not once the board renders them.
  queryClient
    .fetchQuery(workItemFilterOptionsQueryOptions(factory))
    .then(({ actorIds }) => queryClient.prefetchQuery(boardActivityQueryOptions(factory, board, actorIds)), noop);
}
