import type { TraceQueryScalarPredicate } from '@mastra/core/storage';
import type { SpanQueryArgs, SpansHistogramRequest, UseSpansHistogramArgs } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import {
  exceedsAggregateWindow,
  HISTOGRAM_MEASURES,
  histogramPlan,
} from '@/domains/observability/lib/histogram-buckets';

export type UseSpansHistogramRequestArgs = {
  /** The span list's resolved time range. */
  timeRange: SpanQueryArgs['timeRange'];
  /** The span list's filter predicate (`useSpansListRequest().where`). */
  where?: TraceQueryScalarPredicate;
};

/**
 * What the spans histogram counts: span and error counts over the span list's time range and filters, unless
 * the window is wider than the server aggregates. The host loads it with `useSpansHistogram` from
 * `@mastra/react/hooks/traces`: `SpansExplorer.HistogramSkeleton` while `isLoading`,
 * `SpansExplorer.HistogramError` on `error`, then `SpansExplorer.Histogram` with `data`. No `data` once loaded
 * means the chart can't show: render no chart.
 */
export function useSpansHistogramRequest({ timeRange, where }: UseSpansHistogramRequestArgs): UseSpansHistogramArgs {
  const request = useMemo<SpansHistogramRequest>(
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

  return { request, enabled: !exceedsAggregateWindow(timeRange) };
}
