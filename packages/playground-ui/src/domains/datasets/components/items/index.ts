import { DatasetItemsEmpty } from './dataset-items-empty';
import { DatasetItemsError } from './dataset-items-error';
import { DatasetItemsList, DatasetItemsListSkeleton } from './dataset-items-list';
import { DatasetItemsLoadMoreError } from './dataset-items-load-more-error';
import { DatasetItemsLoadingMore } from './dataset-items-loading-more';
import { DatasetItemsNewItemMenu, DatasetItemsNewItemMenuSkeleton } from './dataset-items-new-item-menu';
import { DatasetItemsNextPage } from './dataset-items-next-page';
import { DatasetItemsNoMatch } from './dataset-items-no-match';
import { DatasetItemsOldVersionNotice } from './dataset-items-old-version-notice';
import { DatasetItemsRoot } from './dataset-items-root';
import { DatasetItemsSearch, DatasetItemsSearchSkeleton } from './dataset-items-search';
import { DatasetItemsSelectionMenu } from './dataset-items-selection-menu';
import { DatasetItemsToolbar } from './dataset-items-toolbar';

/**
 * A dataset's items as a compound component that never fetches and takes no loading flag. The host loads the
 * items (`useDatasetItems`), keeps the search, the sort, the version and the selection (`useItemSelection`), and
 * places the parts in a `DatasetItemsLayout`, picking each state with early returns.
 *
 * @example
 * // A failed next page keeps the rows: render `DatasetItems.LoadMoreError` under them instead.
 * if (items.error && !items.isFetchNextPageError) return <DatasetItemsLayout list={<DatasetItems.Error error={items.error} />} />;
 * if (items.isLoading) return <DatasetItemsLayout toolbar={toolbar} list={<DatasetItems.ListSkeleton sort={sort} />} />;
 * if (items.data.length === 0 && !search) return <DatasetItemsLayout list={<DatasetItems.Empty {...addActions} />} />;
 *
 * <DatasetItems items={items.data} selection={selection} datasetName={dataset.name}>
 *   <DatasetItemsLayout
 *     toolbar={<DatasetItems.Toolbar start={<DatasetItems.Search value={search} onChange={setSearch} />} end={actions} />}
 *     list={<DatasetItems.List selectable onItemClick={openItem}>{footer}</DatasetItems.List>}
 *   />
 * </DatasetItems>
 */
export const DatasetItems = Object.assign(DatasetItemsRoot, {
  List: DatasetItemsList,
  ListSkeleton: DatasetItemsListSkeleton,
  Error: DatasetItemsError,
  Empty: DatasetItemsEmpty,
  Toolbar: DatasetItemsToolbar,
  Search: DatasetItemsSearch,
  SearchSkeleton: DatasetItemsSearchSkeleton,
  OldVersionNotice: DatasetItemsOldVersionNotice,
  NewItemMenu: DatasetItemsNewItemMenu,
  NewItemMenuSkeleton: DatasetItemsNewItemMenuSkeleton,
  SelectionMenu: DatasetItemsSelectionMenu,
  NoMatch: DatasetItemsNoMatch,
  NextPage: DatasetItemsNextPage,
  LoadingMore: DatasetItemsLoadingMore,
  LoadMoreError: DatasetItemsLoadMoreError,
});

export { DatasetItemsLayout } from './dataset-items-layout';
export type { DatasetItemsLayoutProps } from './dataset-items-layout';
export { useDatasetItemsContext } from './dataset-items-context';
export type { DatasetItemsContextValue } from './dataset-items-context';
export type { DatasetItemsProps } from './dataset-items-root';
export type { DatasetItemsListProps } from './dataset-items-list';
export type { DatasetItemsSortKey } from './dataset-items-columns';
export type { DatasetItemsSelectionMenuProps } from './dataset-items-selection-menu';
export type { DatasetItemsAddActions } from './dataset-items-new-item-menu';
export type { DatasetItemsToolbarProps } from './dataset-items-toolbar';
export type { DatasetItemsSearchProps } from './dataset-items-search';
export type { DatasetItemsOldVersionNoticeProps } from './dataset-items-old-version-notice';
export type { DatasetItemsLoadMoreErrorProps } from './dataset-items-load-more-error';
export type { DatasetItemsNextPageProps } from './dataset-items-next-page';
