import type { AggregateTracesArgs, AggregateTracesResponse } from '@mastra/client-js';
import { useMetricsTraceAggregate } from './use-metrics-trace-aggregate';

/** The distinct ids card's two `aggregateTraces()` requests: per bucket, and over the whole range. */
export type MetricsDistinctIdsRequests = {
  series: AggregateTracesArgs;
  /** The same measures over the whole range: bucket counts can't be added up, an id active in two buckets would count twice. */
  totals: AggregateTracesArgs;
};

/**
 * The card as the host renders it: its skeleton while `isLoading`, its error part on `error`, and the
 * previous answers dimmed while `isUpdating`.
 */
export type MetricsDistinctIds = {
  /** The range totals' row and, once it answers too, the per-bucket rows; `undefined` while the totals load. */
  data?: { totals: AggregateTracesResponse; series?: AggregateTracesResponse };
  /** The range totals are loading. */
  isLoading: boolean;
  /** A new scope's answers are loading: `data` holds the previous ones. */
  isUpdating: boolean;
  /** Set once both requests have settled and one failed. */
  error?: Error;
  /** Sends the failed requests again. */
  retry: () => void;
};

/**
 * Distinct ids per bucket and over the range, through the page's aggregate limiter. A failure is
 * reported only once both requests have settled: Retry re-sends only the failed ones, so it can't
 * recover a card whose other request is still in flight.
 */
export function useMetricsDistinctIds({ series, totals }: MetricsDistinctIdsRequests): MetricsDistinctIds {
  const seriesQuery = useMetricsTraceAggregate(series);
  const totalsQuery = useMetricsTraceAggregate(totals);
  const error = seriesQuery.error ?? totalsQuery.error ?? undefined;
  // A new scope keeps the previous answer on screen, so `isLoading` is false there while `isFetching` is not.
  const settled = !seriesQuery.isFetching && !totalsQuery.isFetching;
  const seriesData = seriesQuery.isLoading ? undefined : seriesQuery.data;

  return {
    data: totalsQuery.data && { totals: totalsQuery.data, series: seriesData },
    isLoading: totalsQuery.isLoading,
    isUpdating: seriesQuery.isPlaceholderData || totalsQuery.isPlaceholderData,
    error: settled ? error : undefined,
    retry: () => {
      if (seriesQuery.error) void seriesQuery.refetch();
      if (totalsQuery.error) void totalsQuery.refetch();
    },
  };
}
