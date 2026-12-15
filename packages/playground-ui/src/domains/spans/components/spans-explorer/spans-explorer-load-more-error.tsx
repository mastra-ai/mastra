import { TracesListLoadMoreError } from '../../../traces/components/traces-list/traces-list-load-more-error';

/** Under the rows when the next page failed: the loaded spans stay, and "Try again" asks for the page again. */
export function SpansExplorerLoadMoreError({ onRetry }: { onRetry: () => void }) {
  return <TracesListLoadMoreError label="Could not load more spans." onRetry={onRetry} />;
}
