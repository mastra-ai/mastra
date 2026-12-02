import { TracesListLoadMore } from '@/domains/traces/components/traces-list-view';
import type { TracesListLoadMoreProps } from '@/domains/traces/components/traces-list-view';

/**
 * The end of the list while the host has another page: asks for it once scrolled into view. Render it only
 * while no refresh is in flight, since a next-page request would cancel the refresh.
 */
export function ThreadsExplorerLoadMore(props: TracesListLoadMoreProps) {
  return <TracesListLoadMore {...props} />;
}
