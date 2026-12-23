import { DataList } from '@/ds/components/DataList';

export interface ExperimentResultsListNextPageProps {
  /** Observes the end of the list; the host loads the next page once it scrolls into view. */
  setEndOfListElement: (element: HTMLDivElement | null) => void;
}

/** The end of the list while the host has another page to load. */
export function ExperimentResultsListNextPage({ setEndOfListElement }: ExperimentResultsListNextPageProps) {
  return <DataList.NextPageLoading hasMore setEndOfListElement={setEndOfListElement} />;
}
