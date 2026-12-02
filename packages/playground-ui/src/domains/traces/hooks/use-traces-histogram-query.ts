import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useTraceAggregate } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { selectsRunningStatus } from '../components/traces-explorer/traces-explorer-actions';
import type { TracesFilters } from '../components/traces-explorer/traces-explorer-actions';
import type { TracesExplorerHistogram } from '../components/traces-explorer/traces-explorer-data';
import {
  buildTracesHistogramRequest,
  buildTracesListQuery,
  canShowTracesHistogram,
  resolveTracesSupport,
  sanitizeTracesFiltersFor,
} from '../components/traces-explorer/traces-explorer-support';
import type { TracesExplorerFeatures, TracesRootSource } from '../components/traces-explorer/traces-explorer-support';
import { useTracesDateWindow } from '../components/traces-explorer/use-traces-date-window';
import { previousCountsOverWindow } from '@/domains/observability/lib/previous-counts-over-window';

/** Compares selections, not instants: only filter or date changes move the chart's `now`. */
const SELECTION_CLOCK = new Date(0);

export type UseTracesHistogramQueryArgs = {
  filters: TracesFilters;
  /** The store's capabilities; `undefined` while they load, so nothing is asked yet. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
  rootSource?: TracesRootSource;
};

/**
 * The histogram as the host renders it: its skeleton while `isLoading`, its error part on `error`, and the
 * previous counts in `TracesExplorer.HistogramUpdating` while `isUpdating`.
 */
export type TracesHistogramQuery = {
  /** The counts; `undefined` when the store can't count these filters (render no chart) or before they load. */
  data?: TracesExplorerHistogram;
  isLoading: boolean;
  /** `data` holds the previous counts over the same window while a new filter's counts load. */
  isUpdating: boolean;
  error?: Error;
};

/**
 * Studio's histogram counts, through the Mastra client: `aggregateTraces()` over the list's window with
 * the list's filters. In the component that calls it: `TracesExplorer.HistogramSkeleton` while `isLoading`,
 * `TracesExplorer.HistogramError` on `error`, then `TracesExplorer.Histogram` with `data`. It never asks
 * when the chart can't show (see `canShowTracesHistogram`): no `data` once loaded means no chart.
 */
export function useTracesHistogramQuery({
  filters: rawFilters,
  capabilities,
  features,
  rootSource,
}: UseTracesHistogramQueryArgs): TracesHistogramQuery {
  const {
    withQueryTrace,
    withTraceAggregate,
    withTokenSearch,
    withRootDuration,
    withTimeToFirstChunk,
    withTimeToFirstToken,
    withOutcomeFields,
  } = resolveTracesSupport(capabilities, features);
  const querySupport = {
    withTokenSearch,
    withRootDuration,
    withTimeToFirstChunk,
    withTimeToFirstToken,
    withOutcomeFields,
  };
  const filters = sanitizeTracesFiltersFor(rawFilters, querySupport);
  const { dateFrom, dateTo } = useTracesDateWindow(rawFilters);

  const selectionKey = JSON.stringify(
    buildTracesListQuery({ filters, dateFrom, dateTo, support: querySupport, now: SELECTION_CLOCK }),
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `selectionKey` is the trigger, not an input.
  const now = useMemo(() => new Date(), [selectionKey]);

  // Memoized for its identity: the chart re-buckets when its window changes.
  const request = useMemo(
    () =>
      buildTracesHistogramRequest({
        filters,
        dateFrom,
        dateTo,
        support: { withTokenSearch, withRootDuration, withTimeToFirstChunk, withTimeToFirstToken, withOutcomeFields },
        now,
      }),
    [
      filters,
      dateFrom,
      dateTo,
      withTokenSearch,
      withRootDuration,
      withTimeToFirstChunk,
      withTimeToFirstToken,
      withOutcomeFields,
      now,
    ],
  );

  const shown = canShowTracesHistogram({
    runningSelected: selectsRunningStatus(rawFilters),
    support: { withQueryTrace, withTraceAggregate },
    rootSource,
    timeRange: request.timeRange,
  });
  // Over the same window, the previous counts stay while new ones load; the host dims them (`isUpdating`).
  const { data, isLoading, isPlaceholderData, error } = useTraceAggregate({
    request,
    enabled: shown,
    queryOptions: { placeholderData: previousCountsOverWindow(request.timeRange) },
  });

  return {
    data: shown && data ? { timeRange: request.timeRange, rows: data.rows } : undefined,
    isLoading: shown && isLoading,
    isUpdating: shown && isPlaceholderData,
    error: (shown && error) || undefined,
  };
}
