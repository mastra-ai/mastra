import { DataList } from '@/ds/components/DataList';
import type { DataListSort } from '@/ds/components/DataList';

export interface PromptsListHeaderProps {
  updatedSort?: DataListSort;
  /** Makes Updated sortable. */
  onSortChange?: (sort: DataListSort, key: string) => void;
}

export function PromptsListHeader({ updatedSort, onSortChange }: PromptsListHeaderProps) {
  return (
    <DataList.Top>
      <DataList.TopCell>Name</DataList.TopCell>
      <DataList.TopCell>Description</DataList.TopCell>
      <DataList.TopCell align="center">Has Draft</DataList.TopCell>
      <DataList.TopCell align="center">Is Published</DataList.TopCell>
      {onSortChange ? (
        <DataList.SortableTopCell sortKey="updatedAt" sort={updatedSort} onSortChange={onSortChange}>
          Updated
        </DataList.SortableTopCell>
      ) : (
        <DataList.TopCell>Updated</DataList.TopCell>
      )}
    </DataList.Top>
  );
}
