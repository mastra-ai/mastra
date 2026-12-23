import { LOGS_LIST_VIEW_COLUMNS } from './logs-list-view-columns';
import { LogsDataListSkeleton } from '@/ds/components/LogsDataList';

/** The logs list while the host loads the first page, in the list's columns. */
export function LogsListViewSkeleton() {
  return <LogsDataListSkeleton columns={LOGS_LIST_VIEW_COLUMNS} fit="container" />;
}
