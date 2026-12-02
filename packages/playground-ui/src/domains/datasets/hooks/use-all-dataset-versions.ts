import { useDatasetVersions } from '@mastra/react/hooks/datasets';
import { useEffect } from 'react';

/**
 * Every version of a dataset, newest first, for the version pickers. Pages load one after another;
 * `data` holds the versions loaded so far, from the first page on.
 */
export function useAllDatasetVersions({ datasetId }: { datasetId: string }) {
  const query = useDatasetVersions({ datasetId, queryOptions: { enabled: Boolean(datasetId) } });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;

  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  return { data: query.data, isLoading: query.isLoading, error: query.error };
}
