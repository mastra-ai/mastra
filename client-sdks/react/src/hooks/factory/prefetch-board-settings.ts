import type { BoardPhasesRequest, Factory } from '@mastra/client-js';
import type { QueryClient } from '@tanstack/react-query';

import {
  intakeDryRunQueryOptions,
  intakeOrderQueryOptions,
  intakeTestQueryOptions,
  notRoutedQueryOptions,
  reroutePreviewQueryOptions,
  skippedRulesQueryOptions,
} from './use-board-settings';
import { boardCatalogQueryOptions, intakeRoutesQueryOptions, storedBoardQueryOptions } from './use-boards';
import { factorySkillsQueryOptions } from './use-factory-skills';
import { boardPhasesQueryOptions } from './use-work-items';

/**
 * The reads around every board's settings and routing: the catalog, the skills, the rules, the order and what they
 * filed, and the item an open test names.
 */
function prefetchIntakeReads(queryClient: QueryClient, factory: Factory, test: string | undefined): void {
  void queryClient.prefetchQuery(factorySkillsQueryOptions(factory));
  void queryClient.prefetchQuery(boardCatalogQueryOptions(factory));
  void queryClient.prefetchQuery(intakeRoutesQueryOptions(factory));
  void queryClient.prefetchQuery(intakeOrderQueryOptions(factory));
  void queryClient.prefetchQuery(skippedRulesQueryOptions(factory));
  void queryClient.prefetchQuery(intakeDryRunQueryOptions(factory));
  if (test?.trim()) void queryClient.prefetchQuery(intakeTestQueryOptions(factory, test));
}

/**
 * Sends the reads a board's settings open with, under the keys the host reads them by: the board, the rules around
 * it, the cards in each of its phases (`phases`, the view the board page opens with), and the item `test` names when
 * the page opens with a test.
 */
export function prefetchBoardSettings(
  queryClient: QueryClient,
  factory: Factory,
  { board, phases, test }: { board: string; phases: BoardPhasesRequest; test?: string },
): void {
  void queryClient.prefetchQuery(storedBoardQueryOptions(factory, board));
  void queryClient.prefetchQuery(boardPhasesQueryOptions(factory, phases));
  prefetchIntakeReads(queryClient, factory, test);
}

/**
 * Sends the reads a board's routing opens with: the rules and the intake order, the cards a rule change would
 * move, the first page of Not routed items, and the item `test` names when the page opens with a test.
 */
export function prefetchBoardRouting(queryClient: QueryClient, factory: Factory, { test }: { test?: string }): void {
  void queryClient.prefetchQuery(reroutePreviewQueryOptions(factory));
  void queryClient.prefetchInfiniteQuery(notRoutedQueryOptions(factory));
  prefetchIntakeReads(queryClient, factory, test);
}
