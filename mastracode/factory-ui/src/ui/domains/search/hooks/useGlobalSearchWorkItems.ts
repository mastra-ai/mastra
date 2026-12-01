import { searchQuery } from '@internal/factory-contract';
import { useDebouncedValue } from '@mastra/playground-ui/hooks/use-debounced-value';
import { keepPreviousData, skipToken, useQuery } from '@tanstack/react-query';

import { factoryKeys, useFactory, useSessionCardsQuery } from '@mastra/react/hooks/factory';
import type { BoardSnapshot, WorkItem } from '@internal/factory-contract';

const NO_CARDS: WorkItem[] = [];

function selectUnstarted(board: BoardSnapshot) {
  // A server from before `started=false` ignores it and sends the whole board: keep what was asked for.
  return board.workItems.filter(item => Object.keys(item.sessions).length === 0);
}

/** The server's best unstarted cards for one search text, without the board. */
function useUnstartedSearch(factoryId: string | undefined, search: string) {
  const factory = useFactory(factoryId);
  return useQuery({
    // Under the board key: whatever refreshes the board's cards refreshes these.
    queryKey: [...factoryKeys.workItems(factoryId), 'unstarted', search],
    queryFn: factory ? ({ signal }) => factory.listWorkItems({ started: 'false', q: search }, { signal }) : skipToken,
    select: selectUnstarted,
    // Results stay up between searches instead of emptying while the next ones load.
    placeholderData: keepPreviousData,
  });
}

/**
 * Board cards for the palette, read in parts so opening it never downloads the board. The cards
 * holding a session title the session results. The cards holding none are searched by the server,
 * once typing pauses. Only cards are listed: the server files new issues and pull requests as cards,
 * so no provider is asked for its list.
 */
export function useGlobalSearchWorkItems(factoryId: string | undefined, typed: string) {
  const sessionCards = useSessionCardsQuery(factoryId);
  const withSessions = sessionCards.data?.workItems ?? NO_CARDS;
  // Asked as the server reads it, so `Login` and `login ` share one request and its cached answer.
  const asked = searchQuery(typed);
  const settled = useDebouncedValue(asked, 150);
  // Clearing the box goes back to the cached empty search at once.
  const search = useUnstartedSearch(factoryId, asked === '' ? '' : settled);
  const unstarted = search.data ?? NO_CARDS;

  return {
    withSessions,
    unstarted,
    pending: sessionCards.isLoading || search.isLoading,
    failed: sessionCards.isError || search.isError,
    retry: () => {
      for (const query of [sessionCards, search]) {
        if (query.isError) void query.refetch();
      }
    },
  };
}
