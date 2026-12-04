import { useEffect } from 'react';
import { useDatasetVersions } from './use-dataset-versions';

/**
 * Every version of a dataset, newest first, e.g. for a version picker. Pages load one after another and
 * `data` holds the versions loaded so far, from the first page on. A page that fails stops the paging
 * until `refetch` loads the versions again.
 */
export const useAllDatasetVersions = ({ datasetId }: { datasetId: string }) => {
  const query = useDatasetVersions({ datasetId });
  const { hasNextPage, isFetchingNextPage, fetchNextPage, error } = query;

  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !error) void fetchNextPage();
  }, [error, fetchNextPage, hasNextPage, isFetchingNextPage]);

  return query;
};
