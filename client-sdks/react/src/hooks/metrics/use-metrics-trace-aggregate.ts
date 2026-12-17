import type { AggregateTracesArgs, AggregateTracesResponse } from '@mastra/client-js';
import { keepPreviousData } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import { useTraceAggregate } from '../traces/use-trace-aggregate';
import { useLimitedQueryFn } from './aggregate-limiter';
import type { AggregatePriority } from './request-limiter';

/**
 * `aggregateTraces()` for one metrics card, queued by `priority` behind the page's three-request cap
 * (`AggregateLimiterProvider`). The request carries the frozen window, so it is also the cache key:
 * cards sending the same request share one, and its answer never goes stale: a card mounting later,
 * or a tab opened again, reuses it. Retries come from the client only. A request already sent runs
 * to the end, even if its card unmounts; a queued one nobody observes any more is skipped.
 */
export function useMetricsTraceAggregate(
  request: AggregateTracesArgs,
  { priority, enabled }: { priority?: AggregatePriority; enabled?: boolean } = {},
): UseQueryResult<AggregateTracesResponse> {
  const client = useMastraClient();
  const queryFn = useLimitedQueryFn(() => client.aggregateTraces(request), priority);
  return useTraceAggregate({
    request,
    enabled,
    queryOptions: { queryFn, placeholderData: keepPreviousData, staleTime: Infinity },
  });
}
