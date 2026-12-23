import type { BoardPhasesRequest, Factory } from '@mastra/client-js';
import { noop } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import { failedRunDecisions } from './use-attention-reasons';
import { boardActivityQueryOptions, sessionActivityQueryOptions } from './use-board-activity';
import { boardCatalogQueryOptions, intakeRoutesQueryOptions } from './use-boards';
import { boardDecisionsQueryOptions, itemDecisions, runQueueQueryOptions } from './use-factory-decisions';
import {
  boardPhasesQueryOptions,
  workItemFilterOptionsQueryOptions,
  workItemRunStateQueryOptions,
} from './use-work-items';

/**
 * Sends every read a board screen opens with, under the keys its hooks read them by. A host that knows
 * the board from its URL calls this before the board catalog answers, so the board's reads leave with
 * the catalog rather than once the board mounts behind it. Reads that wait on another (the activity on
 * the people the filters name, a failed run's state on the decisions) are chained here, not across components.
 *
 * `view` is the view the URL asks for (playground-ui's `boardPhasesRequestFromSearch`); leave it out when
 * the URL names a saved view, whose filters only the page can read.
 */
export function prefetchBoardContent(
  queryClient: QueryClient,
  factory: Factory,
  { board, view }: { board: string; view: BoardPhasesRequest | undefined },
): void {
  if (view) void queryClient.prefetchQuery(boardPhasesQueryOptions(factory, view));
  void queryClient.prefetchQuery(boardCatalogQueryOptions(factory));
  void queryClient.prefetchQuery(runQueueQueryOptions(factory));
  void queryClient.prefetchQuery(sessionActivityQueryOptions(factory));
  void queryClient.prefetchQuery(intakeRoutesQueryOptions(factory));
  // A card whose phase run failed says why from its run's state, read as the decisions answer.
  queryClient.fetchQuery(boardDecisionsQueryOptions(factory)).then(page => {
    for (const { workItemId } of failedRunDecisions(itemDecisions(page).effectByItem)) {
      void queryClient.prefetchQuery(workItemRunStateQueryOptions(factory, workItemId));
    }
  }, noop);
  // The activity names everyone the filters offer: it leaves as they answer, not once the board renders them.
  queryClient
    .fetchQuery(workItemFilterOptionsQueryOptions(factory))
    .then(({ actorIds }) => queryClient.prefetchQuery(boardActivityQueryOptions(factory, board, actorIds)), noop);
}
