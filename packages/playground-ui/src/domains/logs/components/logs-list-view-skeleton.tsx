import { LOGS_LIST_VIEW_COLUMNS } from './logs-list-view-columns';
import { LogsListViewHeader } from './logs-list-view-header';
import type { LogsListViewHeaderProps } from './logs-list-view-header';
import { DataList } from '@/ds/components/DataList';
import { LogsDataList } from '@/ds/components/LogsDataList';

export type LogsListViewSkeletonProps = LogsListViewHeaderProps;

/** The logs list while the host loads the first page: the list's own headers over loading rows. */
export function LogsListViewSkeleton({ timestampSort, onSortChange }: LogsListViewSkeletonProps) {
  return (
    <LogsDataList columns={LOGS_LIST_VIEW_COLUMNS} className="min-w-0" fit="container">
      <DataList.LoadingHeader>
        <LogsListViewHeader timestampSort={timestampSort} onSortChange={onSortChange} />
      </DataList.LoadingHeader>
      <DataList.LoadingRows label="Loading logs" />
    </LogsDataList>
  );
}
