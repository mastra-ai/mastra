import type { ReactNode } from 'react';
import { DatasetItemCells } from './dataset-item-cells';
import { COLUMNS, datasetItemsGridColumns } from './dataset-items-columns';
import type { DatasetItemsSortKey } from './dataset-items-columns';
import { useDatasetItemsContext } from './dataset-items-context';
import { DataList, useDataListKeyboard } from '@/ds/components/DataList';
import type { ListSort } from '@/lib/sort/sort-by';

export interface DatasetItemsListProps {
  /** Older versions are read-only: their rows get no checkbox. */
  selectable: boolean;
  onItemClick: (itemId: string) => void;
  /** The item open in the host's item panel. */
  featuredItemId?: string;
  /** When false, arrow/page keyboard navigation only moves focus without opening the item. Defaults to true. */
  selectOnNavigate?: boolean;
  /** Server-side sort; the Created header sorts when `onSortChange` is given. */
  sort?: ListSort<DatasetItemsSortKey>;
  onSortChange?: (direction: 'asc' | 'desc', key: DatasetItemsSortKey) => void;
  /** Under the rows: `DatasetItems.NoMatch`, `DatasetItems.NextPage` or `DatasetItems.LoadingMore`. */
  children?: ReactNode;
}

/** The listed items. On the current version each row gets a checkbox feeding the selection menu. */
export function DatasetItemsList({
  selectable,
  onItemClick,
  featuredItemId,
  selectOnNavigate = true,
  sort,
  onSortChange,
  children,
}: DatasetItemsListProps) {
  const { items, selection } = useDatasetItemsContext();
  const { containerRef, getRowProps } = useDataListKeyboard({
    count: items.length,
    // Arrow/page navigation opens the focused item, keeping the side panel in sync.
    // Guard against the clamped boundary case (same id would toggle the panel closed).
    onNavigate: selectOnNavigate
      ? index => {
          const item = items[index];
          if (item && item.id !== featuredItemId) onItemClick(item.id);
        }
      : undefined,
  });

  const allIds = items.map(item => item.id);
  const isAllSelected = items.length > 0 && selection.selectedCount === items.length;
  const isIndeterminate = selection.selectedCount > 0 && selection.selectedCount < items.length;

  const topCells = <DatasetItemsTopCells sort={sort} onSortChange={onSortChange} />;

  return (
    <DataList columns={datasetItemsGridColumns(selectable)} scrollRef={containerRef} fit="container">
      <DataList.Top hasLeadingCell={selectable}>
        {selectable ? (
          <>
            <DataList.TopSelectCell
              checked={isIndeterminate ? 'indeterminate' : isAllSelected}
              onToggle={() => (isAllSelected ? selection.clearSelection() : selection.selectAll(allIds))}
              aria-label="Select all items"
            />
            <DataList.TopCells colStart={2}>{topCells}</DataList.TopCells>
          </>
        ) : (
          topCells
        )}
      </DataList.Top>

      {items.map((item, index) => {
        const isFeatured = featuredItemId === item.id;
        const row = (
          <DataList.RowButton
            key={item.id}
            colStart={selectable ? 2 : undefined}
            featured={isFeatured}
            data-selected={isFeatured || undefined}
            onClick={() => onItemClick(item.id)}
            {...getRowProps(index)}
          >
            <DatasetItemCells item={item} />
          </DataList.RowButton>
        );
        if (!selectable) return row;
        return (
          <DataList.RowWrapper key={item.id}>
            <DataList.SelectCell
              checked={selection.selectedIds.has(item.id)}
              onToggle={shiftKey => selection.toggle(item.id, shiftKey, allIds)}
              aria-label={`Select item ${item.id}`}
            />
            {row}
          </DataList.RowWrapper>
        );
      })}
      {children}
    </DataList>
  );
}

type DatasetItemsSortProps = Pick<DatasetItemsListProps, 'sort' | 'onSortChange'>;

/** The column headers; Created sorts the list when the host passes `onSortChange`. */
function DatasetItemsTopCells({ sort, onSortChange }: DatasetItemsSortProps) {
  return COLUMNS.map(column =>
    column.sortKey && onSortChange ? (
      <DataList.SortableTopCell
        key={column.name}
        sortKey={column.sortKey}
        sort={sort?.key === column.sortKey ? sort.direction : undefined}
        onSortChange={onSortChange}
      >
        {column.label}
      </DataList.SortableTopCell>
    ) : (
      <DataList.TopCell key={column.name}>{column.label}</DataList.TopCell>
    ),
  );
}

export type DatasetItemsListSkeletonProps = DatasetItemsSortProps & {
  /** Whether the loaded list will have checkboxes (the current version). Defaults to `true`. */
  selectable?: boolean;
};

/** The list's place while the host loads the items: the real header over skeleton rows. */
export function DatasetItemsListSkeleton({ selectable = true, sort, onSortChange }: DatasetItemsListSkeletonProps) {
  const topCells = <DatasetItemsTopCells sort={sort} onSortChange={onSortChange} />;
  return (
    <DataList columns={datasetItemsGridColumns(selectable)} fit="container">
      <DataList.Top hasLeadingCell={selectable}>
        {selectable ? (
          <>
            <DataList.TopCell className="w-8">&nbsp;</DataList.TopCell>
            <DataList.TopCells colStart={2}>{topCells}</DataList.TopCells>
          </>
        ) : (
          topCells
        )}
      </DataList.Top>
      <DataList.LoadingRows label="Loading items" />
    </DataList>
  );
}
