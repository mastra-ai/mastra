import type { EntityType } from '@mastra/core/observability';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { tracesListIdForScope } from '@mastra/playground-ui/domains/traces/components/traces-explorer/traces-explorer-support';
import { TracesPageSkeleton } from '@mastra/playground-ui/domains/traces/components/traces-page-skeleton';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import { useTracesDiscoveryRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-discovery-request';
import { useTracesListRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-request';
import { TRACE_PROPERTY_FILTER_PARAM_BY_FIELD } from '@mastra/playground-ui/domains/traces/trace-filters';
import {
  useTraceColumnPreferencesStorageKey,
  useTraceMetadataFilterFields,
  useTracesCapabilities,
  useTracesListSource,
} from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { STUDIO_TRACES_FEATURES } from './features';
import { useTraceFilterPersistence } from './hooks/use-trace-filter-persistence';
import { useTracesRouteState } from './hooks/use-traces-route-state';
import { useTracesScopeParams } from './hooks/use-traces-scope-params';
import { TracesChart } from './traces-chart';
import { TracesListRows } from './traces-list-rows';
import { TracesPageFrame } from './traces-page-frame';
import { TracesPanel } from './traces-panel';
import { TracesToolbar } from './traces-toolbar';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';

type TracesPageProps = {
  scopedEntityId?: string;
  scopedEntityType?: EntityType;
};

// The agent Chat tab opens its Traces tab filtered to the open conversation. That filter is
// navigation context, so it must not be restored on a later visit.
const SCOPED_UNSAVED_FILTER_PARAMS = [TRACE_PROPERTY_FILTER_PARAM_BY_FIELD.threadId];

export default function TracesPage({ scopedEntityId, scopedEntityType }: TracesPageProps = {}) {
  const isScoped = !!scopedEntityId;
  const [searchParams, setSearchParams] = useSearchParams();

  useTracesScopeParams(searchParams, setSearchParams, scopedEntityId, scopedEntityType);
  const setPersistedSearchParams = useTraceFilterPersistence(searchParams, setSearchParams, {
    storageKey: isScoped ? `mastra:traces:saved-filters:${scopedEntityType}:${scopedEntityId}` : undefined,
    excludeParams: isScoped ? SCOPED_UNSAVED_FILTER_PARAMS : undefined,
  });
  const route = useTracesRouteState(searchParams, setSearchParams, setPersistedSearchParams);

  // A server that can't report its capabilities lists through the legacy endpoint.
  const capabilities = useTracesCapabilities();
  // Resolved from the same capabilities, with the hosted platform's override.
  const { supportsMetrics } = useObservabilityStorageCapabilities();
  // Memoized for its identity: the explorer's config context is recomputed when it changes.
  const metricsSupport = useMemo(() => ({ supported: supportsMetrics }), [supportsMetrics]);
  const scope = useMemo(
    () => (scopedEntityId ? { entityId: scopedEntityId, entityType: scopedEntityType } : undefined),
    [scopedEntityId, scopedEntityType],
  );

  // The explorer never fetches: the page loads its records through the Mastra client and picks each part.
  const columns = useTraceColumnPreferences({ storageKey: useTraceColumnPreferencesStorageKey() });
  const list = useTracesListSource(
    useTracesListRequest({
      filters: route.filters,
      sort: route.sort,
      columns: columns.preferences,
      capabilities: capabilities.data,
      features: STUDIO_TRACES_FEATURES,
    }),
  );
  const discovery = useTraceMetadataFilterFields(
    useTracesDiscoveryRequest({
      filters: route.filters,
      capabilities: capabilities.data,
      features: STUDIO_TRACES_FEATURES,
    }),
  );

  if (capabilities.isLoading) {
    return (
      <TracesPageFrame isScoped={isScoped}>
        <h1 className="sr-only">Traces</h1>
        <TracesPageSkeleton columnPreferences={columns.preferences} listId={tracesListIdForScope(scope)} />
      </TracesPageFrame>
    );
  }

  // A failed page waits for the reader's retry, instead of asking again on every scroll. A refresh in flight
  // waits too: a next-page request would cancel it. The sentinel mounts again once it lands.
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

  const tracesList = (
    <TracesExplorer.List>
      <TracesExplorer.ListHeader />
      <TracesExplorer.ListEmpty />
      <TracesListRows />
      {footer}
    </TracesExplorer.List>
  );
  const listSlot = list.isLoading ? <TracesExplorer.ListSkeleton /> : tracesList;

  return (
    <TracesExplorer
      metricsSupport={metricsSupport}
      selection={route.selection}
      filters={route.filters}
      onChange={route.setState}
      sort={route.sort}
      onSortChange={route.setSort}
      columns={columns.preferences}
      onColumnsChange={columns.setPreferences}
      capabilities={capabilities.data}
      traces={list.data}
      discovery={discovery}
      scope={scope}
      features={STUDIO_TRACES_FEATURES}
    >
      <TracesPageFrame isScoped={isScoped}>
        {/* The toolbar waits for the filter fields, so the filter bar never shows without the fields it offers. */}
        {discovery.isLoading ? (
          <TracesExplorer.Skeleton />
        ) : (
          <TracesExplorer.Body
            toolbar={<TracesToolbar filters={route.filters} capabilities={capabilities.data} />}
            chart={<TracesChart filters={route.filters} capabilities={capabilities.data} />}
            fallback={
              list.error &&
              !list.isFetchNextPageError && (
                <TracesExplorer.ListError
                  sessionExpired={<StudioSessionExpired />}
                  error={list.error}
                  onRetry={list.refetch}
                />
              )
            }
          >
            {listSlot}
            <TracesPanel />
          </TracesExplorer.Body>
        )}
      </TracesPageFrame>
    </TracesExplorer>
  );
}
