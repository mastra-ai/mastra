import { TracesListLoadMore } from '@/domains/traces/components/traces-list/traces-list-load-more';
import type { TracesListLoadMoreProps } from '@/domains/traces/components/traces-list/traces-list-load-more';

/** The end of the list while the host has another page: asks for it once scrolled into view. */
export function ThreadsExplorerLoadMore(props: TracesListLoadMoreProps) {
  return <TracesListLoadMore {...props} />;
}
