import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useSpansFilterBarFields } from '../../hooks/use-spans-filter-bar-fields';
import { useSpansHistogramQuery } from '../../hooks/use-spans-histogram-query';
import { useSpansListRequest, resolveSpansSupport } from '../../hooks/use-spans-list-request';
import { useSpansListSource } from '../../hooks/use-spans-list-source';
import type { SpanSelection } from '../../span-selection';
import { SpansExplorer } from '../spans-explorer';
import { useObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { ObservabilityListUrlState } from '@/domains/observability/hooks/use-observability-list-filters';
import { SPAN_LIST_SORT_FIELDS } from '@/domains/observability/observability-list-url-state';
import { ObservabilitySavedViews, useObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { SavedViewColumnsControl } from '@/domains/observability/saved-views';
import { ColumnsMenuSkeleton } from '@/domains/traces/components/columns-menu';
import { TracesPageSkeleton } from '@/domains/traces/components/traces-page-skeleton';
import { useColumnsMenuSupport } from '@/domains/traces/hooks/use-columns-menu-support';
import { useTraceColumnPreferences } from '@/domains/traces/hooks/use-trace-column-preferences';
import { ActionRow } from '@/ds/components/ActionRow';

/*
 * The spans page composed the way Studio composes it: the Studio data hooks, through the Mastra client,
 * feed the explorer's parts, which never fetch themselves. Specs that check Studio end to end render it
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
  const { data: capabilities } = useObservabilityCapabilities();
  if (!capabilities) {
    return (
      <>
        <h1 className="sr-only">Spans</h1>
        <TracesPageSkeleton />
      </>
    );
  }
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
  const columns = useTraceColumnPreferences({ scope: 'spans' });
  const { query, where } = useSpansListRequest({ filters, capabilities, columns: columns.preferences });
  const list = useSpansListSource({ query, rolling: filters.rolling, fixedStart: filters.datePreset === 'custom' });
  const fields = useSpansFilterBarFields({ timeRange: filters.timeRange, withTokenSearch });
  const histogram = useSpansHistogramQuery({ timeRange: filters.timeRange, where });
  const columnsMenu = useColumnsMenuSupport({ scope: 'spans' });
  // Stable across unrelated renders, so the host's panel can compare it.
  const panelSpans = useMemo(
    () => (list.spans ?? []).map(span => ({ traceId: span.traceId, spanId: span.spanId })),
    [list.spans],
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
                  <SpansExplorer.FilterBar fields={fields} />
                </ActionRow.Start>
                <ActionRow.End>
                  {columnsMenu ? <SpansExplorer.ColumnsMenu support={columnsMenu} /> : <ColumnsMenuSkeleton />}
                </ActionRow.End>
              </ActionRow>
            </>
          }
          chart={histogram && <SpansChart histogram={histogram} />}
          fallback={list.isError && <SpansExplorer.ListError error={list.error} />}
        >
          {list.spans ? (
            <SpansExplorer.List
              footer={
                <ListFooter
                  hasNextPage={list.hasNextPage}
                  isFetchingNextPage={list.isFetchingNextPage}
                  onLoadMore={list.fetchNextPage}
                />
              }
            />
          ) : (
            <SpansExplorer.ListSkeleton />
          )}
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

function SpansChart({ histogram }: { histogram: NonNullable<ReturnType<typeof useSpansHistogramQuery>> }) {
  if (histogram.error) return <SpansExplorer.HistogramError />;
  if (!histogram.data) return <SpansExplorer.HistogramSkeleton />;
  return <SpansExplorer.Histogram data={histogram.data} />;
}

function ListFooter({
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
}: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
}) {
  if (isFetchingNextPage) return <SpansExplorer.LoadingMore />;
  if (hasNextPage) return <SpansExplorer.LoadMore onLoadMore={onLoadMore} />;
  return null;
}

function SpansSavedViews({
  urlState,
  columns,
}: {
  urlState: ObservabilityListUrlState;
  columns: SavedViewColumnsControl;
}) {
  const views = useObservabilitySavedViews({ page: 'spans', ...urlState, columns });
  if (!views) return null;
  return <ObservabilitySavedViews page="spans" views={views} />;
}
