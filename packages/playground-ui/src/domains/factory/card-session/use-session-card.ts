import { useBoardCatalog, useSessionWorkItemsQuery } from '@mastra/react/hooks/factory';

import { boardOf } from '../card/board-flow';
import type { SessionCardState } from '../session/thread/chat/context/SessionHostContext';

/**
 * The card holding the thread `threadId` of session `sessionId`. A host serves it as its
 * `SessionHostData.useSessionCard`, with the ids its route names.
 */
export function useSessionCard(
  factoryProjectId: string | undefined,
  sessionId: string | undefined,
  threadId: string | undefined,
): SessionCardState {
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
