import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';
import { useObservabilityListFilters } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import { SPAN_LIST_SORT_FIELDS } from '@mastra/playground-ui/domains/observability/observability-list-url-state';
import {
  readSpanSelection,
  spanTraceSearch,
  withSpanSelection,
} from '@mastra/playground-ui/domains/observability/observability-selection-params';
import { SpansExplorer } from '@mastra/playground-ui/domains/spans/components/spans-explorer';
import { useSpansFilterBarFields } from '@mastra/playground-ui/domains/spans/hooks/use-spans-filter-bar-fields';
import {
  resolveSpansSupport,
  useSpansListRequest,
} from '@mastra/playground-ui/domains/spans/hooks/use-spans-list-request';
import type { SpanSelection } from '@mastra/playground-ui/domains/spans/span-selection';
import { ColumnsMenuSkeleton } from '@mastra/playground-ui/domains/traces/components/columns-menu';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import {
  useSpanFilterSuggestions,
  useSpansListSource,
  useTraceColumnPreferencesStorageKey,
  useTraceColumnsSupport,
} from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { SpanDetailSidePanel } from './span-detail-side-panel';
import { SpansHistogram } from './spans-histogram';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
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
  const columns = useTraceColumnPreferences({
    scope: 'spans',
    storageKey: useTraceColumnPreferencesStorageKey('spans'),
  });
  const { query, where } = useSpansListRequest({ filters, capabilities, columns: columns.preferences });
  const list = useSpansListSource({ query, rolling: filters.rolling, fixedStart: filters.datePreset === 'custom' });
  const suggestions = useSpanFilterSuggestions({ timeRange: filters.timeRange });
  const fields = useSpansFilterBarFields({ capabilities, suggestions, withTokenSearch });
  const columnsMenu = useTraceColumnsSupport({ scope: 'spans' });
  // Stable across unrelated renders, so the side panel can compare it.
  const panelSpans = useMemo(
    () => (list.spans ?? []).map(span => ({ traceId: span.traceId, spanId: span.spanId })),
    [list.spans],
  );

  // A refresh in flight waits: a next-page request would cancel it. The sentinel mounts again once it lands.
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
      <SpansExplorer.ListRows errorDetails={renderErrorDetails} />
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
        onSelectionChange={selectSpan}
        spans={list.spans}
      >
        <SpansExplorer.Body
          toolbar={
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
          }
          chart={<SpansHistogram timeRange={filters.timeRange} where={where} />}
          fallback={
            list.isError &&
            !list.isFetchNextPageError && (
              <SpansExplorer.ListError sessionExpired={<StudioSessionExpired />} error={list.error} />
            )
          }
        >
          {list.isLoading ? <SpansExplorer.ListSkeleton /> : spansList}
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
