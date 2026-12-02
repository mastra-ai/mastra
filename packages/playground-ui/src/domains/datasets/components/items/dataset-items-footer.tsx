import { TracesListLoadMoreError } from '@/domains/traces/components/traces-list/traces-list-load-more-error';
import { TracesListLoadingMore } from '@/domains/traces/components/traces-list/traces-list-loading-more';
import { DataList } from '@/ds/components/DataList';

/** Under the header when a search matches no item. */
export function DatasetItemsNoMatch() {
  return <DataList.NoMatch message="No items match your search" />;
}

export interface DatasetItemsNextPageProps {
  /** Observes the end of the list; the host loads the next page once it scrolls into view. */
  setEndOfListElement: (element: HTMLDivElement | null) => void;
}

/** The end of the list while the host has another page to load. */
export function DatasetItemsNextPage({ setEndOfListElement }: DatasetItemsNextPageProps) {
  return <DataList.NextPageLoading hasMore setEndOfListElement={setEndOfListElement} />;
}

/** Under the rows while the host loads the next page. */
export function DatasetItemsLoadingMore() {
  return <TracesListLoadingMore label="Loading more items" />;
}

export interface DatasetItemsLoadMoreErrorProps {
  /** Asks for the failed page again (e.g. the list's `fetchNextPage`). */
  onRetry: () => void;
}

/** Under the rows when the next page failed: the loaded rows stay, and "Try again" asks for the page again. */
export function DatasetItemsLoadMoreError({ onRetry }: DatasetItemsLoadMoreErrorProps) {
  return <TracesListLoadMoreError label="Could not load more items." onRetry={onRetry} />;
}
