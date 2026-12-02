import { TracesListLoadingMore } from '@/domains/traces/components/traces-list-view';

/** Under the rows while the host loads the next page. */
export function ThreadsExplorerLoadingMore() {
  return <TracesListLoadingMore resource="threads" />;
}
