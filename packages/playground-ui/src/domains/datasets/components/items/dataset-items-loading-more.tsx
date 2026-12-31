import { TracesListLoadingMore } from '@/domains/traces/components/traces-list/traces-list-loading-more';

/** Under the rows while the host loads the next page. */
export function DatasetItemsLoadingMore() {
  return <TracesListLoadingMore label="Loading more items" />;
}
