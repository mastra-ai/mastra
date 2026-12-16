import type { LogsListViewNextPageProps } from './logs-list-view-next-page';
import { LogsDataList } from '@/ds/components/LogsDataList';

export type LogsListViewLoadingMoreProps = LogsListViewNextPageProps;

/** The end of the list while the host loads the next page. */
export function LogsListViewLoadingMore({ setEndOfListElement }: LogsListViewLoadingMoreProps) {
  return <LogsDataList.NextPageLoading isLoading label="Loading more logs" setEndOfListElement={setEndOfListElement} />;
}
