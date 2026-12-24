import type { GetTraceScoreResponse } from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraQueryOptions } from '../shared/query-options';

type useTraceScoreProps<TData> = {
  traceId?: string;
  scoreId?: string;
  queryOptions?: MastraQueryOptions<GetTraceScoreResponse, TData>;
};

/**
 * One of a trace's scores, by ID, whichever of its spans it was saved on.
 * Does not guard on empty ids; pass `queryOptions: { enabled }` to skip the fetch.
 */
export const useTraceScore = <TData = GetTraceScoreResponse>({
  traceId = '',
  scoreId = '',
  queryOptions,
}: useTraceScoreProps<TData>): UseQueryResult<TData, Error> => {
  const client = useMastraClient();
  return useQuery<GetTraceScoreResponse, Error, TData>({
    queryKey: ['trace-score', traceId, scoreId],
    queryFn: () => client.getTraceScore({ traceId, scoreId }),
    ...queryOptions,
  });
};
