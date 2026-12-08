import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { useObservabilityListFilters } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import { SPAN_LIST_SORT_FIELDS } from '@mastra/playground-ui/domains/observability/observability-list-url-state';
import { SpansExplorer } from '@mastra/playground-ui/domains/spans/components/spans-explorer';
import { useSpansFilterBarFields } from '@mastra/playground-ui/domains/spans/hooks/use-spans-filter-bar-fields';
import {
  resolveSpansSupport,
  useSpansListRequest,
} from '@mastra/playground-ui/domains/spans/hooks/use-spans-list-request';
import { ColumnsMenuSkeleton } from '@mastra/playground-ui/domains/traces/components/columns-menu';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import {
  useSpanFilterSuggestions,
  useSpansListSource,
  useTraceColumnPreferencesStorageKey,
  useTraceColumnsSupport,
} from '@mastra/react/hooks/traces';
import { SpansHistogram } from './spans-histogram';
import { TraceErrorHoverDetails } from './trace-error-hover-details';

/** The spans explorer, its records loaded through the MCP tools; opening a span draws it in its trace. */

/** A failed row's full error, loaded on hover. */
const renderErrorDetails = (row: TracesListErrorRow) => <TraceErrorHoverDetails {...row} />;
export function SpansList({
  capabilities,
  onOpen,
}: {
  capabilities: GetObservabilityCapabilitiesResponse;
  onOpen: (selection: { traceId: string; spanId: string } | undefined) => void;
}) {
  const { withTokenSearch } = resolveSpansSupport(capabilities);
  const filters = useObservabilityListFilters(undefined, { sortFields: SPAN_LIST_SORT_FIELDS, withTokenSearch });
  const columns = useTraceColumnPreferences({
    scope: 'spans',
    storageKey: useTraceColumnPreferencesStorageKey('spans'),
  });
  const { query, where } = useSpansListRequest({ filters, capabilities, columns: columns.preferences });
  const list = useSpansListSource({ query, rolling: filters.rolling, fixedStart: filters.datePreset === 'custom' });
  const suggestions = useSpanFilterSuggestions({ timeRange: filters.timeRange });
  const fields = useSpansFilterBarFields({ capabilities, suggestions, withTokenSearch });
  const columnsMenu = useTraceColumnsSupport({ scope: 'spans' });
  // A refresh in flight waits: a next-page request would cancel it. The sentinel mounts again once it lands.
  const canLoadMore = list.hasNextPage && !list.isFetchNextPageError && !list.isFetching;
  // The rows loaded before a failed page stay above its retry.
  const pageFailed = list.isFetchNextPageError && !list.isFetching;
  const footer = (
    <>
      {list.isFetchingNextPage && <SpansExplorer.LoadingMore />}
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
  const listSlot = list.isLoading ? <SpansExplorer.ListSkeleton /> : spansList;

  return (
    <SpansExplorer
      capabilities={capabilities}
      filters={filters}
      columns={columns.preferences}
      onColumnsChange={columns.setPreferences}
      selection={undefined}
      onSelectionChange={onOpen}
      spans={list.spans}
    >
      <SpansExplorer.Body
        toolbar={
          <div className="flex items-center justify-between gap-2">
            <SpansExplorer.FilterBar fields={fields} timeRangeDisabled={list.isLoading} />
            {columnsMenu.isLoading ? <ColumnsMenuSkeleton /> : <SpansExplorer.ColumnsMenu support={columnsMenu.data} />}
          </div>
        }
        chart={<SpansHistogram timeRange={filters.timeRange} where={where} />}
        fallback={
          list.isError &&
          !list.isFetchNextPageError && (
            <SpansExplorer.ListError sessionExpired={<SessionExpired />} error={list.error} />
          )
        }
      >
        {listSlot}
      </SpansExplorer.Body>
    </SpansExplorer>
  );
}
