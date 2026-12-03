import { useDatasetVersions } from '@mastra/react/hooks/datasets';
import { useEffect } from 'react';

/**
 * Every version of a dataset, newest first, for the version pickers. Pages load one after another;
 * `data` holds the versions loaded so far, from the first page on. A failed page stops the paging until
 * `refetch` loads the versions again.
 */
export function useAllDatasetVersions({ datasetId }: { datasetId: string }) {
  const query = useDatasetVersions({ datasetId, queryOptions: { enabled: Boolean(datasetId) } });
  const { hasNextPage, isFetchingNextPage, fetchNextPage, error } = query;

  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !error) void fetchNextPage();
  }, [error, fetchNextPage, hasNextPage, isFetchingNextPage]);

  return { data: query.data, isLoading: query.isLoading, error: query.error, refetch: query.refetch };
}
