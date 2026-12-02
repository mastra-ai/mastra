import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { readSpanSelection, spanTraceSearch, withSpanSelection } from '@mastra/playground-ui/domains/observability';
import { useObservabilityListFilters } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import { SPAN_LIST_SORT_FIELDS } from '@mastra/playground-ui/domains/observability/observability-list-url-state';
import { SpansExplorer } from '@mastra/playground-ui/domains/spans/components/spans-explorer';
import { useSpansFilterBarFields } from '@mastra/playground-ui/domains/spans/hooks/use-spans-filter-bar-fields';
import { useSpansHistogramQuery } from '@mastra/playground-ui/domains/spans/hooks/use-spans-histogram-query';
import type { SpansHistogramQuery } from '@mastra/playground-ui/domains/spans/hooks/use-spans-histogram-query';
import {
  resolveSpansSupport,
  useSpansListRequest,
} from '@mastra/playground-ui/domains/spans/hooks/use-spans-list-request';
import { useSpansListSource } from '@mastra/playground-ui/domains/spans/hooks/use-spans-list-source';
import type { SpanSelection } from '@mastra/playground-ui/domains/spans/span-selection';
import { ColumnsMenuSkeleton } from '@mastra/playground-ui/domains/traces/components/columns-menu';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list-view';
import { useColumnsMenuSupport } from '@mastra/playground-ui/domains/traces/hooks/use-columns-menu-support';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { SpanDetailSidePanel } from './span-detail-side-panel';
import { StudioTraceErrorDetails } from '@/domains/traces/components/studio-trace-error-details';

/** A failed row's full error, loaded on hover. Module-level, so the list's props keep their identity. */
const renderErrorDetails = (row: TracesListErrorRow) => <StudioTraceErrorDetails {...row} />;

/**
 * The spans explorer as Studio composes it: the page loads the spans, the filter fields, the counts and the
 * columns picker's support through the Mastra client, and picks each part's skeleton or error until its
 * records arrive. The open span, time range, filters and sort live in the URL, so they survive a reload.
 */
export function SpansExplorerPage({ capabilities }: { capabilities: GetObservabilityCapabilitiesResponse }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const selection = readSpanSelection(searchParams);
  const selectSpan = (next: SpanSelection | undefined) =>
    setSearchParams(current => withSpanSelection(current, next), { replace: true });

  const { withTokenSearch } = resolveSpansSupport(capabilities);
  const filters = useObservabilityListFilters(
    { searchParams, setSearchParams },
    { sortFields: SPAN_LIST_SORT_FIELDS, withTokenSearch },
  );
  const columns = useTraceColumnPreferences({ scope: 'spans' });
  const { query, where } = useSpansListRequest({ filters, capabilities, columns: columns.preferences });
  const list = useSpansListSource({ query, rolling: filters.rolling, fixedStart: filters.datePreset === 'custom' });
  const fields = useSpansFilterBarFields({ timeRange: filters.timeRange, withTokenSearch });
  const histogram = useSpansHistogramQuery({ timeRange: filters.timeRange, where });
  const columnsMenu = useColumnsMenuSupport({ scope: 'spans' });
  // Stable across unrelated renders, so the side panel can compare it.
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
        onSelectionChange={selectSpan}
        spans={list.spans}
      >
        <SpansExplorer.Body
          toolbar={
            <ActionRow>
              <ActionRow.Start>
                <SpansExplorer.FilterBar fields={fields} />
              </ActionRow.Start>
              <ActionRow.End>
                {columnsMenu ? <SpansExplorer.ColumnsMenu support={columnsMenu} /> : <ColumnsMenuSkeleton />}
              </ActionRow.End>
            </ActionRow>
          }
          chart={histogram && <SpansChart histogram={histogram} />}
          fallback={list.isError && <SpansExplorer.ListError error={list.error} />}
        >
          {list.spans ? (
            <SpansExplorer.List
              errorDetails={renderErrorDetails}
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
      <SpanDetailSidePanel
        selection={selection}
        spans={panelSpans}
        onSelect={selectSpan}
        onClose={() => selectSpan(undefined)}
        onShowTrace={span => navigate(`/traces?${spanTraceSearch(span)}`)}
      />
    </>
  );
}

/** The spans histogram with the store's counts; its skeleton while they load, its error when they failed. */
function SpansChart({ histogram }: { histogram: SpansHistogramQuery }) {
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
