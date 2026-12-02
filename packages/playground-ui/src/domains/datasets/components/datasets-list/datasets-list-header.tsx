import type { ReactNode } from 'react';
import { useDatasetsList } from './datasets-list-context';
import type { DatasetsSortKey } from './datasets-list-context';
import { DataList } from '@/ds/components/DataList';

function SortableHeaderCell({ sortKey, children }: { sortKey: DatasetsSortKey; children: ReactNode }) {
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

/** The column headers. Name and Last Updated sort the list when the host passes `onSortChange`. */
export function DatasetsListHeader() {
  return (
    <DataList.Top>
      <SortableHeaderCell sortKey="name">Name</SortableHeaderCell>
      <DataList.TopCell>Tags</DataList.TopCell>
      <DataList.TopCell>Version</DataList.TopCell>
      <SortableHeaderCell sortKey="updatedAt">Last Updated</SortableHeaderCell>
      <DataList.TopCell>Experiments</DataList.TopCell>
    </DataList.Top>
  );
}
