import { TracesListLoadingMore } from '@/domains/traces/components/traces-list/traces-list-loading-more';

/** Under the rows while the host loads the next page. */
export function ThreadsExplorerLoadingMore() {
  return <TracesListLoadingMore label="Loading more threads" />;
}
