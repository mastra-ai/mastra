import type { ExperimentTargetType, ListDatasetsParams, MastraClient } from '@mastra/client-js';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type {
  InfiniteData,
  QueryKey,
  UseInfiniteQueryOptions,
  UseInfiniteQueryResult,
  UseQueryResult,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraInfiniteQueryOptions, MastraQueryOptions } from '../shared/query-options';
import { useInView } from '../shared/use-in-view';

type ListDatasetsResponse = Awaited<ReturnType<MastraClient['listDatasets']>>;
type DatasetResponse = Awaited<ReturnType<MastraClient['getDataset']>>;

/**
 * Hook to list all datasets with optional pagination
 */
export const useDatasets = <TData = ListDatasetsResponse>({
  pagination,
  queryOptions,
}: {
  pagination?: { page?: number; perPage?: number };
  queryOptions?: MastraQueryOptions<ListDatasetsResponse, TData>;
} = {}): UseQueryResult<TData, Error> => {
  const client = useMastraClient();
  return useQuery({
    queryKey: ['datasets', pagination],
    queryFn: () => client.listDatasets(pagination),
    placeholderData: previousData => previousData,
    ...queryOptions,
  });
};

const DATASETS_PER_PAGE = 20;

// Large pages, so a picker reaches every dataset in few requests.
const ALL_DATASETS_PER_PAGE = 100;

/**
 * Every dataset, flattened, e.g. for a dataset picker that must reach them all. Pages load one after another
 * and `data` holds the datasets loaded so far, from the first page on: the list is complete once
 * `hasNextPage` is false. A page that fails stops the paging until `refetch` loads the datasets again.
 */
export const useAllDatasets = ({ enabled = true }: { enabled?: boolean } = {}): UseInfiniteQueryResult<
  DatasetRecord[],
  Error
> => {
  const client = useMastraClient();
  const query = useInfiniteQuery({
    queryKey: ['datasets', 'all'],
    enabled,
    queryFn: ({ pageParam }) => client.listDatasets({ page: pageParam, perPage: ALL_DATASETS_PER_PAGE }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _, lastPageParam) => (lastPage.pagination.hasMore ? lastPageParam + 1 : undefined),
    select: (data: InfiniteData<ListDatasetsResponse, number>) => data.pages.flatMap(page => page.datasets),
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage, error } = query;

  // A disabled observer only reads the cache: it never pages, even over a cached first page.
  useEffect(() => {
    if (enabled && hasNextPage && !isFetchingNextPage && !error) void fetchNextPage();
  }, [enabled, error, fetchNextPage, hasNextPage, isFetchingNextPage]);

  return query;
};

export interface DatasetTargetFilter {
  targetType?: ExperimentTargetType | '';
  targetId?: string;
}

export type DatasetsOrderBy = NonNullable<ListDatasetsParams['orderBy']>;

type DatasetRecord = ListDatasetsResponse['datasets'][number];

export type UseInfiniteDatasetsResult<TData = DatasetRecord[]> = UseInfiniteQueryResult<TData, Error> & {
  setEndOfListElement: (element: HTMLDivElement | null) => void;
};

/** The read behind `useInfiniteDatasets`, also used to load its first page ahead of a page. */
export const infiniteDatasetsQueryOptions = (
  client: MastraClient,
  { filter, orderBy }: { filter?: DatasetTargetFilter; orderBy?: DatasetsOrderBy } = {},
): UseInfiniteQueryOptions<
  ListDatasetsResponse,
  Error,
  InfiniteData<ListDatasetsResponse, number>,
  QueryKey,
  number
> => {
  const targetType = filter?.targetType || undefined;
  const targetIds = filter?.targetId ? [filter.targetId] : undefined;
  return {
    queryKey: ['datasets', 'infinite', { targetType, targetIds, orderBy }],
    queryFn: ({ pageParam }) =>
      client.listDatasets({ page: pageParam, perPage: DATASETS_PER_PAGE, targetType, targetIds, orderBy }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _, lastPageParam) => {
      if (!lastPage?.datasets?.length || !lastPage.pagination?.hasMore) {
        return undefined;
      }
      return lastPageParam + 1;
    },
  };
};

/**
 * Hook to list datasets with infinite scroll pagination, optionally scoped server-side to a target.
 * `data` defaults to the flattened dataset list; a user `select` replaces that flattening.
 */
export const useInfiniteDatasets = <TData = DatasetRecord[]>({
  filter,
  orderBy,
  queryOptions,
}: {
  filter?: DatasetTargetFilter;
  orderBy?: DatasetsOrderBy;
  queryOptions?: MastraInfiniteQueryOptions<ListDatasetsResponse, TData, QueryKey, number>;
} = {}): UseInfiniteDatasetsResult<TData> => {
  const client = useMastraClient();
  const { inView: isEndOfListInView, setRef: setEndOfListElement } = useInView();

  const query = useInfiniteQuery({
    ...infiniteDatasetsQueryOptions(client, { filter, orderBy }),
    select: (data: InfiniteData<ListDatasetsResponse, number>) =>
      data.pages.flatMap(page => page?.datasets ?? []) as TData,
    ...queryOptions,
  });

  useEffect(() => {
    if (isEndOfListInView && query.hasNextPage && !query.isFetchingNextPage) {
      void query.fetchNextPage();
    }
  }, [isEndOfListInView, query]);

  return { ...query, setEndOfListElement };
};

// The datasetIds filter accepts at most 100 ids per request.
const DATASET_IDS_PER_REQUEST = 100;

/**
 * Datasets matching the given ids, in one request per 100 ids, e.g. to name the datasets of listed
 * experiments without paging through every dataset. Ids without a dataset are absent from the result.
 */
export const useDatasetsByIds = ({
  datasetIds,
}: {
  datasetIds: readonly string[];
}): UseQueryResult<DatasetRecord[], Error> => {
  const client = useMastraClient();
  const uniqueIds = [...new Set(datasetIds)].toSorted();

  return useQuery({
    queryKey: ['datasets', 'by-ids', uniqueIds],
    enabled: uniqueIds.length > 0,
    queryFn: async () => {
      const batches: string[][] = [];
      for (let index = 0; index < uniqueIds.length; index += DATASET_IDS_PER_REQUEST) {
        batches.push(uniqueIds.slice(index, index + DATASET_IDS_PER_REQUEST));
      }
      const responses = await Promise.all(batches.map(batch => client.listDatasets({ datasetIds: batch })));
      return responses.flatMap(response => response.datasets);
    },
    // Loading more experiments adds ids; keep the names already resolved meanwhile.
    placeholderData: previousData => previousData,
  });
};

/**
 * Hook to fetch a single dataset by ID
 *
 * Does not guard on empty ids; pass `queryOptions: { enabled }` to skip the fetch.
 */
export const useDataset = <TData = DatasetResponse>({
  datasetId,
  queryOptions,
}: {
  datasetId: string;
  queryOptions?: MastraQueryOptions<DatasetResponse, TData>;
}): UseQueryResult<TData, Error> => {
  const client = useMastraClient();
  return useQuery({
    queryKey: ['dataset', datasetId],
    queryFn: () => client.getDataset(datasetId),
    ...queryOptions,
  });
};
