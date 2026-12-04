import { TracesListLoadMoreError } from '@/domains/traces/components/traces-list/traces-list-load-more-error';

/** Under the rows when the next page failed: the loaded threads stay, and "Try again" asks for the page again. */
export function ThreadsExplorerLoadMoreError({ onRetry }: { onRetry: () => void }) {
  return <TracesListLoadMoreError label="Could not load more threads." onRetry={onRetry} />;
}
