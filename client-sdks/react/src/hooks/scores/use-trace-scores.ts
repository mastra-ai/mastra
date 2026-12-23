import type { ListScoresResponse } from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraQueryOptions } from '../shared/query-options';
import { getTraceSpanScoresRefetchInterval } from './use-trace-span-scores';

type useTraceScoresProps<TData> = {
  traceId?: string;
  page?: number;
  queryOptions?: MastraQueryOptions<ListScoresResponse, TData>;
};

/**
 * A trace's scores, whichever of its spans they were saved on, a page at a time.
 * Does not guard on an empty id; pass `queryOptions: { enabled }` to skip the fetch.
 */
export const useTraceScores = <TData = ListScoresResponse>({
  traceId = '',
  page,
  queryOptions,
}: useTraceScoresProps<TData>): UseQueryResult<TData, Error> => {
  const client = useMastraClient();
  return useQuery<ListScoresResponse, Error, TData>({
    queryKey: ['trace-scores', traceId, page],
    queryFn: () => client.listScoresByTrace({ traceId, page: page || 0, perPage: 10 }),
    refetchInterval: getTraceSpanScoresRefetchInterval,
    gcTime: 0,
    staleTime: 0,
    ...queryOptions,
  });
};
