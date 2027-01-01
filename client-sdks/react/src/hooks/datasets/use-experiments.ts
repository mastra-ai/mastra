import type { MastraClient } from '@mastra/client-js';
import type {
  InfiniteData,
  QueryKey,
  UseInfiniteQueryOptions,
  UseInfiniteQueryResult,
  UseQueryResult,
} from '@tanstack/react-query';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraQueryOptions } from '../shared/query-options';

type ListExperimentsResponse = Awaited<ReturnType<MastraClient['listExperiments']>>;
type GetExperimentResponse = Awaited<ReturnType<MastraClient['getExperiment']>>;

/**
 * Hook to list all experiments across all datasets with optional pagination
 */
export const useExperiments = <TData = ListExperimentsResponse>({
  pagination,
  queryOptions,
}: {
  pagination?: { page?: number; perPage?: number };
  queryOptions?: MastraQueryOptions<ListExperimentsResponse, TData>;
} = {}): UseQueryResult<TData, Error> => {
  const client = useMastraClient();
  return useQuery({
    queryKey: ['experiments', pagination],
    queryFn: () => client.listExperiments(pagination),
    ...queryOptions,
  });
};

type ExperimentRecord = ListExperimentsResponse['experiments'][number];

// Large pages, so a summary over every experiment needs few requests.
const ALL_EXPERIMENTS_PER_PAGE = 100;

/** The read behind `useAllExperiments`, also used to load its first page ahead of a page. */
export const allExperimentsQueryOptions = (
  client: MastraClient,
): UseInfiniteQueryOptions<
  ListExperimentsResponse,
  Error,
  InfiniteData<ListExperimentsResponse, number>,
  QueryKey,
  number
> => ({
  queryKey: ['experiments', 'all'],
  queryFn: ({ pageParam }) => client.listExperiments({ page: pageParam, perPage: ALL_EXPERIMENTS_PER_PAGE }),
  initialPageParam: 0,
  getNextPageParam: (lastPage, _, lastPageParam) => (lastPage.pagination.hasMore ? lastPageParam + 1 : undefined),
});

/**
 * Every experiment across all datasets, flattened, e.g. to count each dataset's experiments. Pages load one
 * after another and `data` holds the experiments loaded so far, from the first page on: the list is complete
 * once `hasNextPage` is false. A page that fails stops the paging until `refetch` loads the experiments again.
 */
export const useAllExperiments = (): UseInfiniteQueryResult<ExperimentRecord[], Error> => {
  const query = useInfiniteQuery({
    ...allExperimentsQueryOptions(useMastraClient()),
    select: (data: InfiniteData<ListExperimentsResponse, number>) => data.pages.flatMap(page => page.experiments),
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage, error } = query;

  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !error) void fetchNextPage();
  }, [error, fetchNextPage, hasNextPage, isFetchingNextPage]);

  return query;
};

/**
 * Hook to fetch a single experiment by ID without knowing its dataset
 */
export const useExperiment = <TData = GetExperimentResponse>({
  experimentId,
  queryOptions,
}: {
  experimentId: string;
  queryOptions?: MastraQueryOptions<GetExperimentResponse, TData>;
}): UseQueryResult<TData, Error> => {
  const client = useMastraClient();
  return useQuery({
    queryKey: ['experiment', experimentId],
    queryFn: () => client.getExperiment(experimentId),
    ...queryOptions,
  });
};
