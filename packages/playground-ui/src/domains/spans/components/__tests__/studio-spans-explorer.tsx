import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import {
  useSpanFilterSuggestions,
  useSpansHistogram,
  useSpansListSource,
  useTraceColumnPreferencesStorageKey,
  useTraceColumnsSupport,
} from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useSpansFilterBarFields } from '../../hooks/use-spans-filter-bar-fields';
import { useSpansHistogramRequest } from '../../hooks/use-spans-histogram-request';
import type { UseSpansHistogramRequestArgs } from '../../hooks/use-spans-histogram-request';
import { useSpansListRequest, resolveSpansSupport } from '../../hooks/use-spans-list-request';
import type { SpanSelection } from '../../span-selection';
import { SpansExplorer } from '../spans-explorer';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { useObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { ObservabilityListUrlState } from '@/domains/observability/hooks/use-observability-list-filters';
import { SPAN_LIST_SORT_FIELDS } from '@/domains/observability/observability-list-url-state';
import { ObservabilitySavedViews, useObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { SavedViewColumnsControl } from '@/domains/observability/saved-views';
import { useHostSavedViewRecords } from '@/domains/observability/saved-views/__tests__/fixtures/use-host-saved-view-records';
import { ColumnsMenuSkeleton } from '@/domains/traces/components/columns-menu';
import { TracesPageSkeleton } from '@/domains/traces/components/traces-page-skeleton';
import { useTraceColumnPreferences } from '@/domains/traces/hooks/use-trace-column-preferences';
import { ActionRow } from '@/ds/components/ActionRow';
import { LoadingMore } from '@/ds/components/LoadingMore';

/*
 * The spans page composed the way Studio composes it: the data hooks of `@mastra/react/hooks/traces`, through
 * the Mastra client, feed the explorer's parts, which never fetch themselves. Specs that check Studio end to end render it
 * against MSW.
 */

export type SpansExplorerPanelArgs = {
  selection: SpanSelection | undefined;
  /** Loaded spans, in list order, for the panel's previous/next buttons. */
  spans: SpanSelection[];
  onSelect: (selection: SpanSelection) => void;
  onClose: () => void;
};

export type StudioSpansExplorerProps = {
  selection: SpanSelection | undefined;
  onSelectionChange: (selection: SpanSelection | undefined) => void;
  /** The open span's panel, in the host's own side panel or drawer. */
  renderPanel: (args: SpansExplorerPanelArgs) => ReactNode;
  /** The host's search params, so the time range, filters and sort survive a reload. Omitted: kept in memory. */
  urlState?: ObservabilityListUrlState;
};

export function StudioSpansExplorer(props: StudioSpansExplorerProps) {
  const { data: capabilities, isLoading } = useObservabilityCapabilities();
  if (isLoading) {
    return (
      <>
        <h1 className="sr-only">Spans</h1>
        <TracesPageSkeleton />
      </>
    );
  }
  // Studio's page says the store can't query spans; the specs here only run on stores that can.
  if (!capabilities) return null;
  return <LoadedSpansExplorer {...props} capabilities={capabilities} />;
}

function LoadedSpansExplorer({
  capabilities,
  selection,
  onSelectionChange,
  renderPanel,
  urlState,
}: StudioSpansExplorerProps & { capabilities: GetObservabilityCapabilitiesResponse }) {
  const { withTokenSearch } = resolveSpansSupport(capabilities);
  const filters = useObservabilityListFilters(urlState, { sortFields: SPAN_LIST_SORT_FIELDS, withTokenSearch });
  const columns = useTraceColumnPreferences({
    scope: 'spans',
    storageKey: useTraceColumnPreferencesStorageKey('spans'),
  });
  const { query, where } = useSpansListRequest({ filters, capabilities, columns: columns.preferences });
  const list = useSpansListSource({ query, rolling: filters.rolling, fixedStart: filters.datePreset === 'custom' });
  const suggestions = useSpanFilterSuggestions({ timeRange: filters.timeRange });
  const fields = useSpansFilterBarFields({ capabilities, suggestions, withTokenSearch });
  const columnsMenu = useTraceColumnsSupport({ scope: 'spans' });
  // Stable across unrelated renders, so the host's panel can compare it.
  const panelSpans = useMemo(
    () => (list.spans ?? []).map(span => ({ traceId: span.traceId, spanId: span.spanId })),
    [list.spans],
  );

  const canLoadMore = list.hasNextPage && !list.isFetchNextPageError && !list.isFetching;
  // The rows loaded before a failed page stay above its retry.
  const pageFailed = list.isFetchNextPageError && !list.isFetching;
  const footer = (
    <>
      <LoadingMore loading={list.isFetchingNextPage} label="Loading more spans" />
      {pageFailed && <SpansExplorer.LoadMoreError onRetry={list.fetchNextPage} />}
      {canLoadMore && <SpansExplorer.LoadMore onLoadMore={list.fetchNextPage} />}
    </>
  );

  const spansList = (
    <SpansExplorer.List>
      <SpansExplorer.ListHeader />
      <SpansExplorer.ListEmpty />
      <SpansExplorer.ListRows />
      {footer}
    </SpansExplorer.List>
  );

  return (
    <>
      <SpansExplorer
        capabilities={capabilities}
        filters={filters}
        columns={columns.preferences}
        onColumnsChange={columns.setPreferences}
        selection={selection}
        onSelectionChange={onSelectionChange}
        spans={list.spans}
      >
        <SpansExplorer.Body
          toolbar={
            <>
              {urlState && <SpansSavedViews urlState={urlState} columns={columns} />}
              <ActionRow>
                <ActionRow.Start>
                  <SpansExplorer.FilterBar fields={fields} timeRangeDisabled={list.isLoading} />
                </ActionRow.Start>
                <ActionRow.End>
                  {columnsMenu.isLoading ? (
                    <ColumnsMenuSkeleton />
                  ) : (
                    <SpansExplorer.ColumnsMenu support={columnsMenu.data} />
                  )}
                </ActionRow.End>
              </ActionRow>
            </>
          }
          chart={<SpansHistogram timeRange={filters.timeRange} where={where} />}
          fallback={
            list.isError &&
            !list.isFetchNextPageError && (
              <SpansExplorer.ListError sessionExpired={<SessionExpired />} error={list.error} />
            )
          }
        >
          {list.isLoading ? <SpansExplorer.ListSkeleton /> : spansList}
        </SpansExplorer.Body>
      </SpansExplorer>
      {renderPanel({
        selection,
        spans: panelSpans,
        onSelect: onSelectionChange,
        onClose: () => onSelectionChange(undefined),
      })}
    </>
  );
}

/** The histogram with the store's counts: its skeleton while they load, its error when they failed. */
function SpansHistogram({ timeRange, where }: UseSpansHistogramRequestArgs) {
  const { data, isLoading, isUpdating, error } = useSpansHistogram(useSpansHistogramRequest({ timeRange, where }));
  if (isLoading) return <SpansExplorer.HistogramSkeleton />;
  if (error) return <SpansExplorer.HistogramError />;
  // The store can't count this window: no chart.
  if (!data) return null;
  const chart = <SpansExplorer.Histogram data={data} />;
  if (isUpdating) return <SpansExplorer.HistogramUpdating>{chart}</SpansExplorer.HistogramUpdating>;
  return chart;
}

function SpansSavedViews({
  urlState,
  columns,
}: {
  urlState: ObservabilityListUrlState;
  columns: SavedViewColumnsControl;
}) {
  const store = useHostSavedViewRecords('spans');
  const views = useObservabilitySavedViews({ page: 'spans', store, ...urlState, columns });
  if (!views) return null;
  return <ObservabilitySavedViews page="spans" views={views} />;
}
