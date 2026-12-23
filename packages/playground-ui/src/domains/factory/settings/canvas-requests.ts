import type { BoardPhasesRequest } from '@mastra/client-js';

import { boardFiltersFromParams, boardPhasesRequest, DEFAULT_BOARD_SORT } from '../index';

/** No filter picked, as the board page first opens. */
const NO_FILTERS = boardFiltersFromParams(new URLSearchParams(), true);

/**
 * The cards view the canvas counts each phase's cards from (`BoardCanvas`'s `cards`): the board page's default view,
 * so opening settings from the board reads its cache.
 */
export function boardCanvasPhasesRequest(boardId: string): BoardPhasesRequest {
  return boardPhasesRequest({
    board: boardId,
    sort: DEFAULT_BOARD_SORT,
    search: '',
    filters: NO_FILTERS,
    windows: {},
    item: undefined,
  });
}
