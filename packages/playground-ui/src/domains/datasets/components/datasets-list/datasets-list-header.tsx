import { SortableHeaderCell } from './sortable-header-cell';
import { DataList } from '@/ds/components/DataList';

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
