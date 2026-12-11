import type { AggregateTracesArgs, AggregateTracesResponse } from '@mastra/client-js';
import { previousCountsOverWindow } from '../observability/previous-counts-over-window';
import { useTraceAggregate } from './use-trace-aggregate';

/** An `aggregateTraces()` request bucketed over a window, as a traces histogram asks for its counts. */
export type TracesHistogramRequest = AggregateTracesArgs & { timeRange: { from: string; to: string } };

export type UseTracesHistogramArgs = {
  request: TracesHistogramRequest;
  /** The chart can show for this request (the store can count it). Nothing is asked while off. */
  enabled: boolean;
};

/**
 * The histogram as the host renders it: its skeleton while `isLoading`, its error part on `error`, and the
 * previous counts dimmed while `isUpdating`.
 */
export type TracesHistogram = {
  /** The counts; `undefined` when the chart can't show (render no chart) or before they load. */
  data?: { timeRange: TracesHistogramRequest['timeRange']; rows: AggregateTracesResponse['rows'] };
  isLoading: boolean;
  /** `data` holds the previous counts over the same window while a new filter's counts load. */
  isUpdating: boolean;
  error?: Error;
};

/**
 * Trace counts over a window, through the Mastra client (`aggregateTraces()`). Over the same window the
 * previous counts stay while new ones load (`isUpdating`); a new window waits for its own counts. No `data`
 * once loaded means no chart.
 */
export function useTracesHistogram({ request, enabled }: UseTracesHistogramArgs): TracesHistogram {
  const { data, isLoading, isPlaceholderData, error } = useTraceAggregate({
    request,
    enabled,
    queryOptions: { placeholderData: previousCountsOverWindow(request.timeRange) },
  });

  return {
    data: enabled && data ? { timeRange: request.timeRange, rows: data.rows } : undefined,
    isLoading: enabled && isLoading,
    isUpdating: enabled && isPlaceholderData,
    error: (enabled && error) || undefined,
  };
}
