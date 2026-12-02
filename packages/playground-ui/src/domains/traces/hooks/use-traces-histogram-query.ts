import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useTraceAggregate } from '@mastra/react/hooks/traces';
import { keepPreviousData } from '@tanstack/react-query';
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

/** Compares selections, not instants: only filter or date changes move the chart's `now`. */
const SELECTION_CLOCK = new Date(0);

export type UseTracesHistogramQueryArgs = {
  filters: TracesFilters;
  /** The store's capabilities; `undefined` while they load, so nothing is asked yet. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
  rootSource?: TracesRootSource;
};

/** The histogram counts, as the host renders them: the chart, its skeleton or its error. */
export type TracesHistogramQuery = {
  /** The counts; `undefined` until they first arrive. Later windows keep the previous counts until theirs land. */
  data?: TracesExplorerHistogram;
  error?: Error;
};

/**
 * Studio's histogram counts, through the Mastra client: `aggregateTraces()` over the list's window with
 * the list's filters. `undefined` when the chart can't show (see `canShowTracesHistogram`), so it never
 * asks. Render `TracesExplorer.HistogramError` on `error`, `TracesExplorer.HistogramSkeleton` until
 * `data`, then `TracesExplorer.Histogram` with it.
 */
export function useTracesHistogramQuery({
  filters: rawFilters,
  capabilities,
  features,
  rootSource,
}: UseTracesHistogramQueryArgs): TracesHistogramQuery | undefined {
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
  const { data, error } = useTraceAggregate({
    request,
    enabled: shown,
    queryOptions: { placeholderData: keepPreviousData },
  });

  if (!shown) return undefined;
  return {
    data: data && { timeRange: request.timeRange, rows: data.rows },
    error: error ?? undefined,
  };
}
