import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { UseTracesHistogramArgs } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { selectsRunningStatus } from '../components/traces-explorer/traces-explorer-actions';
import type { TracesFilters } from '../components/traces-explorer/traces-explorer-actions';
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

export type UseTracesHistogramRequestArgs = {
  filters: TracesFilters;
  /** The store's capabilities; `undefined` while they load, so nothing is asked yet. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
  rootSource?: TracesRootSource;
};

/**
 * What the histogram counts: `aggregateTraces()` over the list's window with the list's filters, and whether
 * the chart can show at all (see `canShowTracesHistogram`). The host loads it with `useTracesHistogram` from
 * `@mastra/react/hooks/traces`: `TracesExplorer.HistogramSkeleton` while `isLoading`,
 * `TracesExplorer.HistogramError` on `error`, then `TracesExplorer.Histogram` with `data`. No `data` once
 * loaded means no chart.
 */
export function useTracesHistogramRequest({
  filters: rawFilters,
  capabilities,
  features,
  rootSource,
}: UseTracesHistogramRequestArgs): UseTracesHistogramArgs {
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

  const enabled = canShowTracesHistogram({
    runningSelected: selectsRunningStatus(rawFilters),
    support: { withQueryTrace, withTraceAggregate },
    rootSource,
    timeRange: request.timeRange,
  });

  return { request, enabled };
}
