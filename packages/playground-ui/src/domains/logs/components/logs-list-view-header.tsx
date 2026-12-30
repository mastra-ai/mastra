import type { DataListSort } from '@/ds/components/DataList';
import { LogsDataList } from '@/ds/components/LogsDataList';

export type LogsListViewHeaderProps = {
  /** Current timestamp sort direction. When `onSortChange` is provided the Date header becomes sortable. */
  timestampSort?: DataListSort;
  onSortChange?: (direction: DataListSort, key: 'timestamp') => void;
};

/** The logs list's column headers, shared by the list and its skeleton so they stay put when the rows land. */
export function LogsListViewHeader({ timestampSort, onSortChange }: LogsListViewHeaderProps) {
  return (
    <LogsDataList.Top>
      {onSortChange ? (
        <LogsDataList.SortableTopCell sortKey="timestamp" sort={timestampSort} onSortChange={onSortChange}>
          Date
        </LogsDataList.SortableTopCell>
      ) : (
        <LogsDataList.TopCell>Date</LogsDataList.TopCell>
      )}
      <LogsDataList.TopCell>Time</LogsDataList.TopCell>
      <LogsDataList.TopCell>Level</LogsDataList.TopCell>
      <LogsDataList.TopCell>Entity</LogsDataList.TopCell>
      <LogsDataList.TopCell>Message</LogsDataList.TopCell>
      <LogsDataList.TopCell>Data</LogsDataList.TopCell>
    </LogsDataList.Top>
  );
}
