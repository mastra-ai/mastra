import { TracesListLoadMoreError } from '@/domains/traces/components/traces-list/traces-list-load-more-error';

export interface DatasetItemsLoadMoreErrorProps {
  /** Asks for the failed page again (e.g. the list's `fetchNextPage`). */
  onRetry: () => void;
}

/** Under the rows when the next page failed: the loaded rows stay, and "Try again" asks for the page again. */
export function DatasetItemsLoadMoreError({ onRetry }: DatasetItemsLoadMoreErrorProps) {
  return <TracesListLoadMoreError label="Could not load more items." onRetry={onRetry} />;
}
