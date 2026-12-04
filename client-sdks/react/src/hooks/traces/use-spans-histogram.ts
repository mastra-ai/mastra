import type { AggregateSpansArgs, AggregateSpansResponse } from '@mastra/client-js';
import { useSpanAggregateAvailable } from '../capabilities/use-span-aggregate-available';
import { previousCountsOverWindow } from '../observability/previous-counts-over-window';
import { useSpanAggregate } from './use-span-aggregate';

/** An `aggregateSpans()` request bucketed over a window, as a spans histogram asks for its counts. */
export type SpansHistogramRequest = AggregateSpansArgs & { timeRange: { from: string; to: string } };

export type UseSpansHistogramArgs = {
  request: SpansHistogramRequest;
  /** The chart can show for this request (e.g. the window is short enough to aggregate). Nothing is asked while off. */
  enabled: boolean;
};

/**
 * The histogram as the host renders it: its skeleton while `isLoading`, its error part on `error`, and the
 * previous counts dimmed while `isUpdating`.
 */
export type SpansHistogram = {
  /** The counts; `undefined` when the store can't count this window (render no chart) or before they load. */
  data?: { timeRange: SpansHistogramRequest['timeRange']; rows: AggregateSpansResponse['rows'] };
  isLoading: boolean;
  /** `data` holds the previous counts over the same window while a new filter's counts load. */
  isUpdating: boolean;
  error?: Error;
};

/**
 * Span and error counts over a window, through the Mastra client (`aggregateSpans()`), once the store says it
 * can aggregate spans. Over the same window the previous counts stay while new ones load (`isUpdating`). No
 * `data` once loaded means no chart.
 */
export function useSpansHistogram({ request, enabled }: UseSpansHistogramArgs): SpansHistogram {
  const aggregateAvailable = useSpanAggregateAvailable();
  const shown = enabled && aggregateAvailable.enabled;
  const { data, isLoading, isPlaceholderData, error } = useSpanAggregate({
    request,
    enabled: shown,
    queryOptions: { placeholderData: previousCountsOverWindow(request.timeRange) },
  });

  return {
    data: shown && data ? { timeRange: request.timeRange, rows: data.rows } : undefined,
    // The capability check itself is a request: the chart's place is held until it answers.
    isLoading: aggregateAvailable.isLoading || (shown && isLoading),
    isUpdating: shown && isPlaceholderData,
    error: (shown && error) || undefined,
  };
}
