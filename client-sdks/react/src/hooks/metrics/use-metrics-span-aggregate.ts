import type { AggregateSpansArgs, AggregateSpansResponse } from '@mastra/client-js';
import { keepPreviousData } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import { useSpanAggregate } from '../traces/use-span-aggregate';
import { useLimitedQueryFn } from './aggregate-limiter';
import type { AggregatePriority } from './request-limiter';

/** `aggregateSpans()` for one metrics card, through the same limiter and caching as `useMetricsTraceAggregate()`. */
export function useMetricsSpanAggregate(
  request: AggregateSpansArgs,
  { priority, enabled }: { priority?: AggregatePriority; enabled?: boolean } = {},
): UseQueryResult<AggregateSpansResponse> {
  const client = useMastraClient();
  const queryFn = useLimitedQueryFn(() => client.aggregateSpans(request), priority);
  return useSpanAggregate({
    request,
    enabled,
    queryOptions: { queryFn, placeholderData: keepPreviousData, staleTime: Infinity },
  });
}
