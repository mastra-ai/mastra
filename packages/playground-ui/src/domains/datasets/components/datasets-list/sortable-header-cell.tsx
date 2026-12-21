import type { ReactNode } from 'react';
import type { DatasetsSortKey } from './datasets-list-context';
import { useDatasetsList } from './datasets-list-context';
import { DataList } from '@/ds/components/DataList';

export function SortableHeaderCell({ sortKey, children }: { sortKey: DatasetsSortKey; children: ReactNode }) {
  const { sort, onSortChange } = useDatasetsList();
  if (!onSortChange) return <DataList.TopCell>{children}</DataList.TopCell>;
  return (
    <DataList.SortableTopCell
      sortKey={sortKey}
      sort={sort?.key === sortKey ? sort.direction : undefined}
      onSortChange={onSortChange}
    >
      {children}
    </DataList.SortableTopCell>
  );
}
