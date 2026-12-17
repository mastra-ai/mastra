import { useQueryClient } from '@tanstack/react-query';
import type { QueryFunctionContext } from '@tanstack/react-query';
import { createContext, use, useState } from 'react';
import type { ReactNode } from 'react';
import { createRequestLimiter, MAX_AGGREGATES_IN_FLIGHT } from './request-limiter';
import type { AggregatePriority, RequestLimiter } from './request-limiter';

const AggregateLimiterContext = createContext<RequestLimiter | undefined>(undefined);

/**
 * Caps `aggregateTraces()` and `aggregateSpans()` requests at three in flight; the rest queue by
 * priority. Inside another one it reuses that limiter, so a provider rendered higher up shares one
 * cap across every dashboard below it.
 */
export function AggregateLimiterProvider({ children }: { children: ReactNode }) {
  const outer = use(AggregateLimiterContext);
  const [own] = useState(() => (outer ? undefined : createRequestLimiter(MAX_AGGREGATES_IN_FLIGHT)));
  return <AggregateLimiterContext value={outer ?? own}>{children}</AggregateLimiterContext>;
}

/** The page's limiter, from the nearest `AggregateLimiterProvider` (playground-ui's `MetricsProvider` renders one). */
export function useAggregateLimiter(): RequestLimiter {
  const limiter = use(AggregateLimiterContext);
  if (!limiter) throw new Error('useAggregateLimiter must be used inside MetricsProvider or AggregateLimiterProvider');
  return limiter;
}

/**
 * A React Query `queryFn` that waits for a slot in the page's limiter. It ignores React Query's abort
 * signal: under StrictMode, or when a card unmounts mid-flight, aborting would throw away a request
 * the next mount asks for again. A queued request is skipped instead when no card observes its query
 * by the time it reaches the front.
 */
export function useLimitedQueryFn<T>(
  task: () => Promise<T>,
  priority?: AggregatePriority,
): (context: QueryFunctionContext) => Promise<T> {
  const limiter = useAggregateLimiter();
  const queryClient = useQueryClient();
  return ({ queryKey }) =>
    limiter.run(task, {
      priority,
      isWanted: () => (queryClient.getQueryCache().find({ queryKey, exact: true })?.getObserversCount() ?? 0) > 0,
    });
}
