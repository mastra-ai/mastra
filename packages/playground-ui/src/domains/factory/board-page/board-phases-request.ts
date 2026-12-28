import { searchQuery } from '@internal/factory-contract';

import type { BoardPhasesRequest } from '@mastra/client-js';
import { BOARD_FILTER_FIELDS, boardFiltersFromParams } from './board-filters';
import type { BoardFilterState } from './board-filters';
import { BOARD_VIEW_QUERY } from './board-saved-views';
import { BOARD_SORT_QUERY, DEFAULT_BOARD_SORT, isBoardSort } from './board-sort';
import type { BoardSort } from './board-sort';
import { BOARD_SEARCH_QUERY } from './use-board-view';

/** How many cards the server lists in a phase the request names no window for. */
const PHASE_PAGE = 50;
/** The deepest window the server accepts. */
const DEEPEST_PHASE_WINDOW = 999_999;
/** The longest search the server accepts. */
const LONGEST_SEARCH = 200;
const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `text` is a card id. The server refuses a card named by anything else, and nothing else names one. */
function isCardId(text: string): boolean {
  return CARD_ID.test(text);
}

/**
 * What the server is asked to list a board view. The page and the route loader both build it here,
 * so the loader's read is the one the page then waits for.
 */
export function boardPhasesRequest({
  board,
  sort,
  search,
  filters,
  windows,
  item,
}: {
  board: string;
  sort: BoardSort;
  search: string;
  /** As links and saved views store them: every id a picked person stands for. */
  filters: BoardFilterState;
  /** How many cards each deepened phase lists. */
  windows: Readonly<Record<string, number>>;
  /** The card a link names, to show however deep its phase holds it. */
  item: string | undefined;
}): BoardPhasesRequest {
  const picked: BoardPhasesRequest['filters'] = {};
  for (const filter of BOARD_FILTER_FIELDS) {
    if (filters[filter].size > 0) picked[filter] = [...filters[filter]].sort();
  }
  return {
    board,
    sort,
    q: searchQuery(search).slice(0, LONGEST_SEARCH),
    filters: picked,
    windows,
    ...(item !== undefined && isCardId(item) ? { item } : {}),
  };
}

/** The window that lists a phase twice as deep as the `listed` cards it shows. */
export function deeperPhaseWindow(listed: number): number {
  return Math.min(Math.max(listed, PHASE_PAGE) * 2, DEEPEST_PHASE_WINDOW);
}

/**
 * The view a board URL asks for, before the page reads the catalog: what a route loader prefetches.
 * Undefined when the URL names a saved view, whose filters the browser keeps, so only the page can ask for it.
 */
export function boardPhasesRequestFromSearch(
  board: string,
  searchParams: URLSearchParams,
): BoardPhasesRequest | undefined {
  if (searchParams.has(BOARD_VIEW_QUERY)) return undefined;
  const sort = searchParams.get(BOARD_SORT_QUERY);
  return boardPhasesRequest({
    board,
    sort: sort && isBoardSort(sort) ? sort : DEFAULT_BOARD_SORT,
    search: searchParams.get(BOARD_SEARCH_QUERY) ?? '',
    // Whether the board reviews pull requests is the catalog's to say. Read as if it does: on a board
    // that reviews none, a reviewer filter in the URL makes the board ask for a view of its own.
    filters: boardFiltersFromParams(searchParams, true),
    windows: {},
    item: searchParams.get('item') ?? undefined,
  });
}
