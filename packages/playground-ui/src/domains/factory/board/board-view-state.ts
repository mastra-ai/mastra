import type { ReactNode } from 'react';

import type { BoardLayout } from './board-layout';

import type { SavedView, SavedViewsController } from '@/ds/components/SavedViews';

export type BoardFilterValues = Readonly<Record<string, ReadonlySet<string>>>;

export interface BoardViewSettings<Sort extends string = string> {
  sort: Sort;
  layout: BoardLayout;
}

/** Everything a view keeps: what the board shows, and how. */
export interface BoardViewContent<Sort extends string = string> extends BoardViewSettings<Sort> {
  filters: BoardFilterValues;
}

export interface BoardSortOption<Sort extends string = string> {
  value: Sort;
  label: string;
  icon?: ReactNode;
}

/** What the board toolbar reads and drives; the host decides where it lives (URL, local state). */
export interface BoardViewState<Sort extends string = string> extends BoardViewContent<Sort> {
  savedViews: SavedViewsController<BoardViewSettings<Sort>>;
  search: string;
  /** The layout All cards has, or goes back to once the open view is left. */
  allCardsLayout: BoardLayout;
  /** What a saved view holds, read the way the board reads it (e.g. one entry for a person with several accounts). */
  contentOf: (savedView: SavedView<BoardViewSettings<Sort>>) => BoardViewContent<Sort>;
  setSearch: (next: string) => void;
  setSort: (next: Sort) => void;
  setLayout: (next: BoardLayout) => void;
  resetFilters: () => void;
  /** Saves what the board shows as a new view and opens it. False when it couldn't be stored. */
  saveAsView: (name: string) => boolean | Promise<boolean>;
}
