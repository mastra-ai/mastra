import { LogsDataList } from '@/ds/components/LogsDataList';

export interface LogsListViewNextPageProps {
  /** Observes the end of the list; the host loads the next page once it scrolls into view (`useLogs`). */
  setEndOfListElement: (element: HTMLDivElement | null) => void;
}

/** The end of the list, observed so the host can load the next page. */
export function LogsListViewNextPage({ setEndOfListElement }: LogsListViewNextPageProps) {
  return <LogsDataList.NextPageLoading setEndOfListElement={setEndOfListElement} />;
}
