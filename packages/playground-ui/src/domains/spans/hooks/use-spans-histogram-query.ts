import type { AggregateSpansArgs, AggregateSpansResponse } from '@mastra/client-js';
import type { TraceQueryScalarPredicate } from '@mastra/core/storage';
import { useSpanAggregateAvailable } from '@mastra/react/hooks/capabilities';
import { useSpanAggregate } from '@mastra/react/hooks/traces';
import type { SpanQueryArgs } from '@mastra/react/hooks/traces';
import { keepPreviousData } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
  exceedsAggregateWindow,
  HISTOGRAM_MEASURES,
  histogramPlan,
} from '@/domains/observability/lib/histogram-buckets';

export type UseSpansHistogramQueryArgs = {
  /** The span list's resolved time range. */
  timeRange: SpanQueryArgs['timeRange'];
  /** The span list's filter predicate (`useSpansListRequest().where`). */
  where?: TraceQueryScalarPredicate;
};

/** The span counts, as the host renders them: the chart, its skeleton or its error. */
export type SpansHistogramQuery = {
  /** The counts over the window; `undefined` until they first arrive. Later windows keep the previous ones until theirs land. */
  data?: { timeRange: SpanQueryArgs['timeRange']; rows: AggregateSpansResponse['rows'] };
  error?: Error;
};

/**
 * Span and error counts over the span list's time range and filters, through the Mastra client.
 * `undefined` when the chart can't show: the server can't aggregate spans, or the window is wider than
 * it aggregates. Render `SpansExplorer.HistogramError` on `error`, `SpansExplorer.HistogramSkeleton`
 * until `data`, then `SpansExplorer.Histogram` with it.
 */
export function useSpansHistogramQuery({
  timeRange,
  where,
}: UseSpansHistogramQueryArgs): SpansHistogramQuery | undefined {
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
  const { data, error } = useSpanAggregate({
    request,
    enabled: !hidden,
    queryOptions: { placeholderData: keepPreviousData },
  });

  if (hidden) return undefined;
  return { data: data && { timeRange, rows: data.rows }, error: error ?? undefined };
}
