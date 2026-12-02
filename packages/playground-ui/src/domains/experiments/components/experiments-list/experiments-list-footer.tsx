import { TracesListLoadingMore } from '@/domains/traces/components/traces-list/traces-list-loading-more';
import { DataList } from '@/ds/components/DataList';

/** Under the header when no listed experiment matches the host's filters and no page is left to load. */
export function ExperimentsListNoMatch() {
  return <DataList.NoMatch message="No experiments match your filters" />;
}

export interface ExperimentsListNextPageProps {
  /** Observes the end of the list; the host loads the next page once it scrolls into view. */
  setEndOfListElement: (element: HTMLDivElement | null) => void;
}

/** The end of the list while the host has another page to load. */
export function ExperimentsListNextPage({ setEndOfListElement }: ExperimentsListNextPageProps) {
  return <DataList.NextPageLoading hasMore setEndOfListElement={setEndOfListElement} />;
}

/** Under the rows while the host loads the next page. */
export function ExperimentsListLoadingMore() {
  return <TracesListLoadingMore label="Loading more experiments" />;
}
