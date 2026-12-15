import type { MastraClient } from '@mastra/client-js';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import { isObservabilityUnavailableError, isUnsupportedObservabilityOperationError } from '../query/query-utils';
import type { MastraInfiniteQueryOptions } from '../shared/query-options';

import { useInView } from '../shared/use-in-view';
import type { LogRecord } from './types';

type ListLogsArgs = NonNullable<Parameters<MastraClient['listLogsVNext']>[0]>;
type ListLogsResponse = Awaited<ReturnType<MastraClient['listLogsVNext']>>;

interface UseLogsReturn {
  data: LogRecord[] | undefined;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /** Loads the next page; the promise settles when it has loaded or failed. */
  fetchNextPage: () => Promise<unknown>;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  /** Loads the list again from its first page, e.g. after an error. */
  refetch: () => Promise<unknown>;
  isRefetching: boolean;
  setEndOfListElement: (node: HTMLDivElement | null) => void;
}

const LOGS_PER_PAGE = 20;
const LOGS_REFETCH_INTERVAL_MS = 10000;

export type LogsOrderBy = NonNullable<ListLogsArgs['orderBy']>;

const DEFAULT_LOGS_ORDER_BY: LogsOrderBy = { field: 'timestamp', direction: 'DESC' };

export interface LogsFilters {
  filters?: ListLogsArgs['filters'];
  orderBy?: LogsOrderBy;
  /** TanStack overrides spread last. The hook returns the selected log list, so `select` must keep that shape. */
  queryOptions?: MastraInfiniteQueryOptions<
    ListLogsResponse,
    ReturnType<typeof selectLogs>,
    readonly unknown[],
    number
  >;
}

function getNextPageParam(lastPage: ListLogsResponse | undefined, _allPages: unknown, lastPageParam: number) {
  if (lastPage?.pagination?.hasMore) {
    return lastPageParam + 1;
  }
  return undefined;
}

/** Deduplicates logs across loaded pages. Offset-based pagination duplicates rows at the page
 *  boundary whenever new logs are inserted between sequential `fetchNextPage` calls — without
 *  this filter the duplicates produce duplicate React keys and chaotic virtualizer offsets.
 *  Falls back to the full serialized record when `logId` is absent so logs that happen to
 *  share `(timestamp, message, data)` but differ in other fields aren't collapsed. */
function selectLogs(data: { pages: ListLogsResponse[] }) {
  const seen = new Set<string>();
  const result = [];
  for (const page of data.pages) {
    for (const log of page.logs ?? []) {
      const key = log.logId ?? JSON.stringify(log);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(log);
    }
  }
  return result;
}

export function getLogsRefetchInterval(query: { state: { error: unknown } }) {
  if (
    isUnsupportedObservabilityOperationError(query.state.error, 'logs') ||
    isObservabilityUnavailableError(query.state.error)
  ) {
    return false;
  }
  return LOGS_REFETCH_INTERVAL_MS;
}

export const useLogs: (props?: LogsFilters) => UseLogsReturn = ({
  filters,
  orderBy = DEFAULT_LOGS_ORDER_BY,
  queryOptions,
}: LogsFilters = {}) => {
  const client = useMastraClient();
  const { inView: isEndOfListInView, setRef: setEndOfListElement } = useInView();

  const query = useInfiniteQuery<ListLogsResponse, Error, ReturnType<typeof selectLogs>, readonly unknown[], number>({
    queryKey: ['logs', filters, orderBy],
    queryFn: ({ pageParam }) =>
      client.listLogsVNext({
        pagination: { page: pageParam, perPage: LOGS_PER_PAGE },
        filters,
        orderBy,
      }),
    initialPageParam: 0,
    getNextPageParam,
    select: selectLogs,
    retry: false,
    refetchInterval: getLogsRefetchInterval,
    ...queryOptions,
  });

  const { hasNextPage, isFetchingNextPage, fetchNextPage, data, isLoading, isError, error, refetch, isRefetching } =
    query;

  useEffect(() => {
    if (isEndOfListInView && hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [isEndOfListInView, hasNextPage, isFetchingNextPage, fetchNextPage]);

  return {
    data,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    isLoading,
    isError,
    error,
    refetch,
    isRefetching,
    setEndOfListElement,
  };
};
