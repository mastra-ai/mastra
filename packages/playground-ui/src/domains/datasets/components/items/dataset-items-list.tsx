import type { ReactNode } from 'react';
import { DatasetItemCells } from './dataset-item-cells';
import { datasetItemsGridColumns } from './dataset-items-columns';
import { useDatasetItemsContext } from './dataset-items-context';
import { DatasetItemsHeaderCells } from './dataset-items-header-cells';
import type { DatasetItemsHeaderCellsProps } from './dataset-items-header-cells';
import { DataList, useDataListKeyboard } from '@/ds/components/DataList';

export interface DatasetItemsListProps extends DatasetItemsHeaderCellsProps {
  /** Older versions are read-only: their rows get no checkbox. */
  selectable: boolean;
  onItemClick: (itemId: string) => void;
  /** The item open in the host's item panel. */
  featuredItemId?: string;
  /** When false, arrow/page keyboard navigation only moves focus without opening the item. Defaults to true. */
  selectOnNavigate?: boolean;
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

  const topCells = <DatasetItemsHeaderCells sort={sort} onSortChange={onSortChange} />;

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
