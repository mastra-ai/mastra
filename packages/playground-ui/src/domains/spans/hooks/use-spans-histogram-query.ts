import type { AggregateSpansArgs, AggregateSpansResponse } from '@mastra/client-js';
import type { TraceQueryScalarPredicate } from '@mastra/core/storage';
import { useSpanAggregateAvailable } from '@mastra/react/hooks/capabilities';
import { useSpanAggregate } from '@mastra/react/hooks/traces';
import type { SpanQueryArgs } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import {
  exceedsAggregateWindow,
  HISTOGRAM_MEASURES,
  histogramPlan,
} from '@/domains/observability/lib/histogram-buckets';
import { previousCountsOverWindow } from '@/domains/observability/lib/previous-counts-over-window';

export type UseSpansHistogramQueryArgs = {
  /** The span list's resolved time range. */
  timeRange: SpanQueryArgs['timeRange'];
  /** The span list's filter predicate (`useSpansListRequest().where`). */
  where?: TraceQueryScalarPredicate;
};

/**
 * The histogram as the host renders it: its skeleton while `isLoading`, its error part on `error`, and the
 * previous counts in `SpansExplorer.HistogramUpdating` while `isUpdating`.
 */
export type SpansHistogramQuery = {
  /** The counts; `undefined` when the store can't count this window (render no chart) or before they load. */
  data?: { timeRange: SpanQueryArgs['timeRange']; rows: AggregateSpansResponse['rows'] };
  isLoading: boolean;
  /** `data` holds the previous counts over the same window while a new filter's counts load. */
  isUpdating: boolean;
  error?: Error;
};

/**
 * Span and error counts over the span list's time range and filters, through the Mastra client. In the
 * component that calls it: `SpansExplorer.HistogramSkeleton` while `isLoading`, `SpansExplorer.HistogramError`
 * on `error`, then `SpansExplorer.Histogram` with `data`. No `data` once loaded means the chart can't show
 * (the server can't aggregate spans, or the window is wider than it aggregates): render no chart.
 */
export function useSpansHistogramQuery({ timeRange, where }: UseSpansHistogramQueryArgs): SpansHistogramQuery {
  const aggregateAvailable = useSpanAggregateAvailable();

  const request = useMemo<AggregateSpansArgs>(
    () => ({
      timeRange,
      ...(where ? { where } : {}),
      interval: histogramPlan(timeRange).interval,
      measures: [...HISTOGRAM_MEASURES],
      // No groupBy means a single group; the default limit would multiply past the server's row cap.
      limit: 1,
    }),
    [timeRange, where],
  );

  const hidden = !aggregateAvailable.enabled || exceedsAggregateWindow(timeRange);
  // Over the same window, the previous counts stay while new ones load; the host dims them (`isUpdating`).
  const { data, isLoading, isPlaceholderData, error } = useSpanAggregate({
    request,
    enabled: !hidden,
    queryOptions: { placeholderData: previousCountsOverWindow(timeRange) },
  });

  return {
    data: !hidden && data ? { timeRange, rows: data.rows } : undefined,
    // The capability check itself is a request: the chart's place is held until it answers.
    isLoading: aggregateAvailable.isLoading || (!hidden && isLoading),
    isUpdating: !hidden && isPlaceholderData,
    error: (!hidden && error) || undefined,
  };
}
