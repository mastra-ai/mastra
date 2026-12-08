import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesExplorerState, TracesSort } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list';
import { TracesPageSkeleton } from '@mastra/playground-ui/domains/traces/components/traces-page-skeleton';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import { useTracesDiscoveryRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-discovery-request';
import { useTracesListRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-request';
import {
  useTraceColumnPreferencesStorageKey,
  useTraceMetadataFilterFields,
  useTracesCapabilities,
  useTracesListSource,
} from '@mastra/react/hooks/traces';
import { FEATURES, NO_METRICS } from './explorer-features';
import { TraceErrorHoverDetails } from './trace-error-hover-details';
import { TracesFilterBar } from './traces-filter-bar';
import { TracesHistogram } from './traces-histogram';

/**
 * The traces explorer, fed through the built-in MCP server's tools: the app's client calls them through
 * `createMcpFetch`, the data hooks of `@mastra/react` load the records with it, and the explorer's parts draw them. The
 * parts never fetch: this app picks each one's skeleton or error until its records arrive.
 */

/** A failed row's full error, loaded on hover. */
const renderErrorDetails = (row: TracesListErrorRow) => <TraceErrorHoverDetails {...row} />;
export function TracesList({
  state,
  onChange,
  sort,
  onSortChange,
}: {
  state: TracesExplorerState;
  onChange: (next: TracesExplorerState) => void;
  sort: TracesSort;
  onSortChange: (next: TracesSort) => void;
}) {
  // A server that can't report its capabilities lists through the legacy endpoint.
  const capabilities = useTracesCapabilities();
  const columns = useTraceColumnPreferences({ storageKey: useTraceColumnPreferencesStorageKey() });
  const list = useTracesListSource(
    useTracesListRequest({
      filters: state.filters,
      sort,
      columns: columns.preferences,
      capabilities: capabilities.data,
      features: FEATURES,
    }),
  );
  const discovery = useTraceMetadataFilterFields(
    useTracesDiscoveryRequest({ filters: state.filters, capabilities: capabilities.data, features: FEATURES }),
  );
  if (capabilities.isLoading) return <TracesPageSkeleton columnPreferences={columns.preferences} />;

  // A failed page waits for the reader's retry, instead of asking again on every scroll.
  // A refresh in flight waits too: a next-page request would cancel it. The sentinel mounts again once it lands.
  const canLoadMore = list.hasNextPage && !list.error && !list.isFetching;
  // The rows loaded before a failed page stay above its retry.
  const pageFailed = list.isFetchNextPageError && !list.isFetching;
  const footer = (
    <>
      {list.isFetchingNextPage && <TracesExplorer.LoadingMore />}
      {pageFailed && <TracesExplorer.LoadMoreError onRetry={list.fetchNextPage} />}
      {canLoadMore && <TracesExplorer.LoadMore onLoadMore={list.fetchNextPage} />}
    </>
  );

  // No usage columns here: the app's tools serve no metrics.
  const tracesList = (
    <TracesExplorer.List>
      <TracesExplorer.ListHeader />
      <TracesExplorer.ListEmpty />
      <TracesExplorer.ListRows errorDetails={renderErrorDetails} />
      {footer}
    </TracesExplorer.List>
  );
  const listSlot = list.isLoading ? <TracesExplorer.ListSkeleton /> : tracesList;

  return (
    <TracesExplorer
      metricsSupport={NO_METRICS}
      selection={state.selection}
      filters={state.filters}
      onChange={onChange}
      sort={sort}
      onSortChange={onSortChange}
      columns={columns.preferences}
      onColumnsChange={columns.setPreferences}
      capabilities={capabilities.data}
      traces={list.data}
      discovery={discovery}
      features={FEATURES}
    >
      {/* The toolbar waits for the filter fields, so the filter bar never shows without the fields it offers. */}
      {discovery.isLoading ? (
        <TracesExplorer.Skeleton />
      ) : (
        <TracesExplorer.Body
          toolbar={
            <div className="flex items-center justify-between gap-2">
              <TracesFilterBar filters={state.filters} capabilities={capabilities.data} />
              <TracesExplorer.ColumnsMenu />
            </div>
          }
          chart={<TracesHistogram filters={state.filters} capabilities={capabilities.data} />}
          fallback={
            list.error &&
            !list.isFetchNextPageError && (
              <TracesExplorer.ListError sessionExpired={<SessionExpired />} error={list.error} onRetry={list.refetch} />
            )
          }
        >
          {listSlot}
        </TracesExplorer.Body>
      )}
    </TracesExplorer>
  );
}
