import { COLUMNS } from './dataset-items-columns';
import type { DatasetItemsSortKey } from './dataset-items-columns';
import { DataList } from '@/ds/components/DataList';
import type { ListSort } from '@/lib/sort/sort-by';

export interface DatasetItemsHeaderCellsProps {
  /** Server-side sort; the Created header sorts when `onSortChange` is given. */
  sort?: ListSort<DatasetItemsSortKey>;
  onSortChange?: (direction: 'asc' | 'desc', key: DatasetItemsSortKey) => void;
}

export function DatasetItemsHeaderCells({ sort, onSortChange }: DatasetItemsHeaderCellsProps) {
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
