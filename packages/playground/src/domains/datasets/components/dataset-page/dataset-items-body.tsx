import type { DatasetRecord } from '@mastra/client-js';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import {
  DatasetItems,
  DatasetItemsLayout,
  useDatasetItemPanel,
  useDatasetItemsUrlState,
} from '@mastra/playground-ui/domains/datasets';
import type {
  DatasetItemsAddActions,
  DatasetItemsSelectionMenuProps,
  ItemSelectionState,
} from '@mastra/playground-ui/domains/datasets';
import type { ListSort } from '@mastra/playground-ui/sort/sort-by';
import { useUrlSort } from '@mastra/playground-ui/sort/use-url-sort';
import { useDatasetItems } from '@mastra/react/hooks/datasets';
import type { DatasetItemsOrderBy } from '@mastra/react/hooks/datasets';
import { keepPreviousData } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { useDebounce } from 'use-debounce';

const DATASET_ITEMS_SORT_KEYS = ['createdAt'] as const;

const toOrderBy = (sort: ListSort<'createdAt'> | undefined): DatasetItemsOrderBy | undefined =>
  sort && { field: sort.key, direction: sort.direction === 'asc' ? 'ASC' : 'DESC' };

export interface DatasetItemsBodyProps {
  dataset: DatasetRecord;
  /** The checked items, kept above so the dialogs acting on them can clear them. */
  selection: ItemSelectionState;
  addActions: DatasetItemsAddActions;
  /** The actions on the checked items. */
  menu: DatasetItemsSelectionMenuProps;
  /** Page-level actions shown in the toolbar, before New item (the tags editor). */
  toolbarActions?: ReactNode;
}

/**
 * The dataset's items: it loads them for the search, the sort (in the URL) and the version (in the URL), and
 * picks what the items layout shows for each state.
 */
export function DatasetItemsBody({ dataset, selection, addActions, menu, toolbarActions }: DatasetItemsBodyProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { activeVersion, handleVersionChange } = useDatasetItemsUrlState(searchParams, setSearchParams);
  const { sort, onSortChange } = useUrlSort({ searchParams, setSearchParams, allowedKeys: DATASET_ITEMS_SORT_KEYS });
  const [search, setSearch] = useState('');
  const [debouncedSearch] = useDebounce(search, 300);
  const items = useDatasetItems({
    datasetId: dataset.id,
    search: debouncedSearch || undefined,
    version: activeVersion,
    orderBy: toOrderBy(sort),
    // A new search, sort or version keeps the listed items until its own arrive.
    queryOptions: { placeholderData: keepPreviousData },
  });
  const { currentItemId, openItem, close } = useDatasetItemPanel();

  const isOldVersion = activeVersion != null && activeVersion !== dataset.version;
  const searchField = <DatasetItems.Search value={search} onChange={setSearch} />;
  const oldVersionNotice = isOldVersion && (
    <DatasetItems.OldVersionNotice version={activeVersion} onReturnToLatest={() => handleVersionChange(null)} />
  );
  const newItemMenu = !isOldVersion && <DatasetItems.NewItemMenu {...addActions} />;

  if (items.isPending) {
    return (
      <DatasetItemsLayout
        toolbar={
          <DatasetItems.Toolbar
            start={
              <>
                {searchField}
                {oldVersionNotice}
              </>
            }
            end={
              <>
                {toolbarActions}
                {newItemMenu}
              </>
            }
          />
        }
        list={<DatasetItems.ListSkeleton selectable={!isOldVersion} sort={sort} onSortChange={onSortChange} />}
      />
    );
  }
  // Only a failed first page replaces the list: once rows are loaded, a failed refetch or next page keeps them
  // (see the footer below).
  if (items.isLoadingError) {
    return (
      <DatasetItemsLayout
        toolbar={<DatasetItems.Toolbar end={toolbarActions} />}
        list={<DatasetItems.Error error={items.error} sessionExpired={<SessionExpired variant="fill" />} />}
      />
    );
  }
  // An empty dataset shows its empty state; a search that matches nothing keeps the search to edit it.
  if (items.data.length === 0 && !search && !debouncedSearch) {
    return (
      <DatasetItemsLayout
        toolbar={<DatasetItems.Toolbar start={oldVersionNotice} end={toolbarActions} />}
        list={<DatasetItems.Empty {...addActions} />}
      />
    );
  }

  return (
    <DatasetItems items={items.data} selection={selection} datasetName={dataset.name}>
      <DatasetItemsLayout
        toolbar={
          <DatasetItems.Toolbar
            start={
              <>
                {searchField}
                {oldVersionNotice}
              </>
            }
            end={
              <>
                <DatasetItems.SelectionMenu {...menu} />
                {toolbarActions}
                {newItemMenu}
              </>
            }
          />
        }
        list={
          <DatasetItems.List
            selectable={!isOldVersion}
            featuredItemId={currentItemId}
            onItemClick={itemId => (itemId === currentItemId ? close() : openItem(itemId))}
            sort={sort}
            onSortChange={onSortChange}
          >
            {items.data.length === 0 && <DatasetItems.NoMatch />}
            {items.isFetchingNextPage && <DatasetItems.LoadingMore />}
            {items.isFetchNextPageError && !items.isFetchingNextPage && (
              <DatasetItems.LoadMoreError onRetry={() => void items.fetchNextPage()} />
            )}
            {/* The sentinel would ask for the failed page again on its own: "Try again" does it instead. */}
            {items.hasNextPage && !items.isFetchingNextPage && !items.isFetchNextPageError && (
              <DatasetItems.NextPage setEndOfListElement={items.setEndOfListElement} />
            )}
          </DatasetItems.List>
        }
      />
    </DatasetItems>
  );
}
