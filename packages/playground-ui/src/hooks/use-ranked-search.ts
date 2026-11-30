import { useDeferredValue } from 'react';

import { rankBySearch } from '@/lib/search/search-score';

/**
 * The items that answer `query`, best match first: `Shipyard` before `Mothership` for `ship`.
 *
 * `toText` gives each item's name, which ranks highest; `toKeywords` gives other words that still find
 * it (a description, an id, a path) but rank below a match in the name. Ranking reads a deferred copy
 * of `query`, so typing stays responsive while a long list catches up. For a list the user sorts, use
 * `filterBySearch` from `@mastra/playground-ui/lib/search` instead, which keeps that order.
 */
export function useRankedSearch<T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string,
  toKeywords?: (item: T) => readonly string[],
): T[] {
  const deferredQuery = useDeferredValue(query);
  return rankBySearch(items, deferredQuery, toText, toKeywords);
}
