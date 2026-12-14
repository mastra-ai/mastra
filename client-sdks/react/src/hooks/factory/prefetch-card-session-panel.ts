import type { Factory, WorkItem } from '@mastra/client-js';
import { noop } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import { sessionActivityQueryOptions } from './use-board-activity';
import { boardCatalogQueryOptions } from './use-boards';
import { boardDecisionsQueryOptions, runQueueQueryOptions } from './use-factory-decisions';
import { sessionWorkItemsQueryOptions, workItemInSnapshot, workItemQueryOptions } from './use-work-items';

/** The card a session page shows: the one its draft route starts a session for, or the one holding the open session. */
export type CardSessionPanelCard = { workItemId: string } | { sessionId: string };

export interface CardSessionPanelPrefetchOptions {
  /** Replaces each read's own freshness, e.g. `Infinity` for a loader that only fills in what the cache lacks. */
  staleTime?: number;
}

/**
 * Sends every read `useCardSessionPanel` and the card's `useCardControls` open with, under the keys they
 * read them by: the card, the board catalog, the decisions and who holds the cards, plus the run queue
 * on a card's draft. It resolves once the card and the catalog answered, so a held navigation can wait
 * for the panel, and never rejects: the page shows a read that failed. A card's draft resolves with the
 * card, or undefined when it is gone or couldn't be read, so a host can chain its own reads on it.
 * A card another read of the tab holds, such as the board it was clicked on, is not read again
 * while that read is fresh.
 */
export function prefetchCardSessionPanel(
  queryClient: QueryClient,
  factory: Factory,
  card: { workItemId: string },
  options?: CardSessionPanelPrefetchOptions,
): Promise<WorkItem | undefined>;
export function prefetchCardSessionPanel(
  queryClient: QueryClient,
  factory: Factory,
  card: { sessionId: string },
  options?: CardSessionPanelPrefetchOptions,
): Promise<void>;
export function prefetchCardSessionPanel(
  queryClient: QueryClient,
  factory: Factory,
  card: CardSessionPanelCard,
  { staleTime }: CardSessionPanelPrefetchOptions = {},
): Promise<WorkItem | undefined | void> {
  // Left out, each read keeps the freshness its options set.
  const fresh = <Read extends object>(read: Read) => (staleTime === undefined ? read : { ...read, staleTime });
  void queryClient.prefetchQuery(fresh(boardDecisionsQueryOptions(factory)));
  void queryClient.prefetchQuery(fresh(sessionActivityQueryOptions(factory)));
  const catalog = queryClient.fetchQuery(fresh(boardCatalogQueryOptions(factory))).catch(noop);
  if ('sessionId' in card) {
    const cards = queryClient.fetchQuery(fresh(sessionWorkItemsQueryOptions(factory, card.sessionId))).catch(noop);
    return Promise.all([cards, catalog]).then(noop);
  }
  // Only a draft says where the card's run would wait.
  void queryClient.prefetchQuery(fresh(runQueueQueryOptions(factory)));
  const item = queryClient
    .fetchQuery(fresh(workItemQueryOptions(factory, card.workItemId, queryClient)))
    .then(board => workItemInSnapshot(board, card.workItemId) ?? undefined, noop);
  return Promise.all([item, catalog]).then(([read]) => read);
}
