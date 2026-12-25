import { boardIdOf } from '@internal/factory-contract';
import type { InstalledBoardInfo, WorkItem } from '@mastra/client-js';

import { useBoardCatalog } from './use-boards';
import { useSessionWorkItemsQuery, useWorkItemQuery } from './use-work-items';

function boardOf(boards: readonly InstalledBoardInfo[] | undefined, item: WorkItem) {
  const id = boardIdOf(item);
  return boards?.find(board => board.id === id);
}

/** A card a draft starts a session for, with its board's catalog. */
export interface DraftCard {
  card: ReturnType<typeof useWorkItemQuery>;
  catalog: ReturnType<typeof useBoardCatalog>;
  /** The card, once its board's catalog has loaded. */
  item: WorkItem | undefined;
  board: InstalledBoardInfo | undefined;
}

/**
 * The card a draft starts a session for, once its board's catalog has loaded, and that board.
 * A card another read of the tab holds, such as the board it was clicked on, shows at once.
 * A route loader can prefetch it with `prefetchCardSessionPanel`.
 */
export function useDraftCard(factoryProjectId: string | undefined, workItemId: string | undefined): DraftCard {
  const card = useWorkItemQuery(factoryProjectId, workItemId);
  const catalog = useBoardCatalog(factoryProjectId);
  const item = catalog.isPending ? undefined : (card.data ?? undefined);
  return { card, catalog, item, board: item && boardOf(catalog.data, item) };
}

/** The card holding a session's thread, the other cards of that session, and the boards they sit on. */
export interface SessionCard {
  item: WorkItem | undefined;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo | undefined;
  boards: readonly InstalledBoardInfo[] | undefined;
  loading: boolean;
  failed: boolean;
  boardsLoading: boolean;
  boardsFailed: boolean;
}

/**
 * The card holding the thread `threadId` of session `sessionId`.
 * A route loader can prefetch it with `sessionWorkItemsQueryOptions` and `boardCatalogQueryOptions`.
 */
export function useSessionCard(
  factoryProjectId: string | undefined,
  sessionId: string | undefined,
  threadId: string | undefined,
): SessionCard {
  const items = useSessionWorkItemsQuery(factoryProjectId, sessionId);
  const boards = useBoardCatalog(factoryProjectId);
  const sessionItems = items.data ?? [];
  const item =
    sessionId && threadId
      ? sessionItems.find(candidate =>
          Object.values(candidate.sessions).some(
            session => session.threadId === threadId && session.sessionId === sessionId,
          ),
        )
      : undefined;

  return {
    item,
    sessionItems,
    board: item ? boardOf(boards.data, item) : undefined,
    boards: boards.data,
    loading: items.isLoading,
    failed: items.isLoadingError,
    boardsLoading: boards.isLoading,
    boardsFailed: boards.isLoadingError,
  };
}
