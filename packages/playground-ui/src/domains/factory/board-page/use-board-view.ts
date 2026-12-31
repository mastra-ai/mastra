import { useBoardNavigation, boardLayoutFromParams, boardLayoutParams } from '../board';

import type { BoardLayout, BoardViewContent } from '../board';
import type { BoardKind } from '../card';
import {
  boardFilterItems,
  boardFilterParams,
  boardFilterStateFromItems,
  boardFiltersFromParams,
  clearOpenCard,
} from './board-filters';
import type { BoardFilterState } from './board-filters';
import { withPeopleFolded, withPeopleUnfolded } from './board-people';
import type { PersonIdentity } from './board-people';
import { BOARD_VIEW_QUERY, boardViewSettingsSchema, savedBoardViewsStorageKey } from './board-saved-views';
import type { FactoryBoardViewSettings } from './board-saved-views';
import { boardSortFromParams, boardSortParams, DEFAULT_BOARD_SORT } from './board-sort';
import type { BoardSort } from './board-sort';
import { useSavedViews } from '@/ds/components/SavedViews';
import type { SavedView, SavedViewContent, SavedViewsController } from '@/ds/components/SavedViews';

export const BOARD_SEARCH_QUERY = 'search';

/** A saved view as the board reads it, or what the board shows now. */
export interface FactoryBoardViewContent extends BoardViewContent<BoardSort> {
  filters: BoardFilterState;
}

export interface BoardView {
  searchParams: URLSearchParams;
  savedViews: SavedViewsController<FactoryBoardViewSettings>;
  filters: BoardFilterState;
  search: string;
  sort: BoardSort;
  layout: BoardLayout;
  /** The layout All cards has, or goes back to once the open view is left. */
  allCardsLayout: BoardLayout;
  contentOf: (savedView: SavedView<FactoryBoardViewSettings>) => FactoryBoardViewContent;
  setFilters: (next: BoardFilterState) => void;
  clearFilters: () => void;
  setSearch: (next: string) => void;
  setSort: (next: BoardSort) => void;
  setLayout: (next: BoardLayout) => void;
  /** Takes every filter off, leaving the search and sort. */
  resetFilters: () => void;
  /** Saves what the board shows as a new view and opens it. False when it couldn't be stored. */
  saveAsView: (name: string) => boolean;
}

export function useBoardView({
  factoryProjectId,
  kind,
  reviewsPullRequests,
  currentUserId,
  personId,
}: {
  factoryProjectId: string;
  kind: BoardKind;
  /** Whether the board reviews pull requests, so offers the requested-reviewer filter. */
  reviewsPullRequests: boolean;
  currentUserId?: string;
  personId: PersonIdentity;
}): BoardView {
  const { searchParams, replaceSearchParams } = useBoardNavigation();

  const replaceParams = replaceSearchParams;

  const openView = (viewId: string | undefined, from: URLSearchParams = searchParams) => {
    const params = new URLSearchParams(from);
    if (viewId) params.set(BOARD_VIEW_QUERY, viewId);
    else params.delete(BOARD_VIEW_QUERY);
    params.delete(BOARD_SEARCH_QUERY);
    clearOpenCard(params);
    replaceParams(params);
  };

  const savedViews = useSavedViews<FactoryBoardViewSettings>({
    storageKey: savedBoardViewsStorageKey(factoryProjectId, kind),
    settingsSchema: boardViewSettingsSchema,
    activeViewId: searchParams.get(BOARD_VIEW_QUERY) ?? undefined,
    onActiveViewChange: viewId => openView(viewId),
  });

  const { applied } = savedViews;
  const pageSettings: FactoryBoardViewSettings = {
    sort: boardSortFromParams(searchParams, currentUserId),
    layout: boardLayoutFromParams(searchParams),
  };
  const contentOf = ({ filters, settings }: SavedViewContent<FactoryBoardViewSettings>): FactoryBoardViewContent => ({
    filters: withPeopleFolded(boardFilterStateFromItems(filters, reviewsPullRequests), personId),
    sort: settings.sort === 'recent-mine' && !currentUserId ? DEFAULT_BOARD_SORT : settings.sort,
    layout: settings.layout,
  });
  const { filters, sort, layout } = applied
    ? contentOf(applied)
    : {
        ...pageSettings,
        filters: withPeopleFolded(boardFiltersFromParams(searchParams, reviewsPullRequests), personId),
      };
  const noFilters = boardFilterStateFromItems([], reviewsPullRequests);

  const setFilters = (next: BoardFilterState) => {
    const stored = withPeopleUnfolded(next, personId);
    const params = applied ? new URLSearchParams(searchParams) : boardFilterParams(searchParams, stored);
    clearOpenCard(params);
    if (applied) savedViews.change({ filters: boardFilterItems(stored) });
    if (params.toString() !== searchParams.toString()) replaceParams(params);
  };

  return {
    searchParams,
    savedViews,
    filters,
    search: searchParams.get(BOARD_SEARCH_QUERY) ?? '',
    sort,
    layout,
    allCardsLayout: pageSettings.layout,
    contentOf,
    setSearch: next => {
      const params = new URLSearchParams(searchParams);
      if (next) params.set(BOARD_SEARCH_QUERY, next);
      else params.delete(BOARD_SEARCH_QUERY);
      clearOpenCard(params);
      replaceSearchParams(params);
    },
    setFilters,
    resetFilters: () => setFilters(noFilters),
    saveAsView: name => {
      const viewId = savedViews.add({
        name,
        filters: boardFilterItems(withPeopleUnfolded(filters, personId)),
        settings: { sort, layout },
      });
      if (!viewId) return false;
      // The filters and sort now belong to the view, so All cards goes back to every card.
      openView(
        viewId,
        applied ? searchParams : boardSortParams(boardFilterParams(searchParams, noFilters), DEFAULT_BOARD_SORT),
      );
      return true;
    },
    clearFilters: () => {
      const params = applied ? new URLSearchParams(searchParams) : boardFilterParams(searchParams, noFilters);
      params.delete(BOARD_SEARCH_QUERY);
      clearOpenCard(params);
      if (applied) savedViews.change({ filters: [] });
      replaceParams(params);
    },
    setSort: (next: BoardSort) => {
      if (applied) savedViews.change({ settings: { ...applied.settings, sort: next } });
      else replaceParams(boardSortParams(searchParams, next));
    },
    setLayout: (next: BoardLayout) => {
      if (applied) savedViews.change({ settings: { ...applied.settings, layout: next } });
      else replaceParams(boardLayoutParams(searchParams, next));
    },
  };
}
