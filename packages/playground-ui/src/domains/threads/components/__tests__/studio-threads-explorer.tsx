import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import {
  useEntityNames,
  useEnvironments,
  useThreadsListSource,
  useTraceColumnPreferencesStorageKey,
  useTraceColumnsSupport,
} from '@mastra/react/hooks/traces';
import { useThreadsFilterBarFields } from '../../hooks/use-threads-filter-bar-fields';
import { useThreadsListRequest } from '../../hooks/use-threads-list-request';
import { ThreadsExplorer } from '../threads-explorer';
import { SessionExpired } from '@/domains/auth/components/session-expired';
import { ObservabilityCapabilityGateSkeleton } from '@/domains/observability/components/observability-capability-gate';
import { useObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { ObservabilityListUrlState } from '@/domains/observability/hooks/use-observability-list-filters';
import { ObservabilitySavedViews, useObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { SavedViewColumnsControl } from '@/domains/observability/saved-views';
import { useHostSavedViewRecords } from '@/domains/observability/saved-views/__tests__/fixtures/use-host-saved-view-records';
import { ColumnsMenuSkeleton } from '@/domains/traces/components/columns-menu';
import { useTraceColumnPreferences } from '@/domains/traces/hooks/use-trace-column-preferences';
import { ActionRow } from '@/ds/components/ActionRow';
import { LoadingMore } from '@/ds/components/LoadingMore';

/*
 * The threads page composed the way Studio composes it: the Studio data hooks, through the Mastra client,
 * feed the explorer's parts, which never fetch themselves. Specs that check Studio end to end render it
 * against MSW.
 */

export type StudioThreadsExplorerProps = {
  selectedThreadId: string | undefined;
  onSelectedThreadChange: (threadId: string | undefined) => void;
  /** The host's search params, so the time range, filters and sort survive a reload. Omitted: kept in memory. */
  urlState?: ObservabilityListUrlState;
};

export function StudioThreadsExplorer(props: StudioThreadsExplorerProps) {
  const { data: capabilities, isLoading } = useObservabilityCapabilities();
  if (isLoading) return <ObservabilityCapabilityGateSkeleton heading="Threads" />;
  // Studio's page says the store can't query threads; the specs here only run on stores that can.
  if (!capabilities) return null;
  return <LoadedThreadsExplorer {...props} capabilities={capabilities} />;
}

function LoadedThreadsExplorer({
  capabilities,
  selectedThreadId,
  onSelectedThreadChange,
  urlState,
}: StudioThreadsExplorerProps & { capabilities: GetObservabilityCapabilitiesResponse }) {
  const filters = useObservabilityListFilters(urlState);
  const columns = useTraceColumnPreferences({
    scope: 'threads',
    storageKey: useTraceColumnPreferencesStorageKey('threads'),
  });
  const { query } = useThreadsListRequest({ filters, capabilities, columns: columns.preferences });
  const list = useThreadsListSource({ query, rolling: filters.rolling, fixedStart: filters.datePreset === 'custom' });
  const { data: entityNames } = useEntityNames();
  const { data: environments } = useEnvironments();
  const fields = useThreadsFilterBarFields({ capabilities, entityNames, environments });
  const columnsMenu = useTraceColumnsSupport({ scope: 'threads' });

  const canLoadMore = list.hasNextPage && !list.isFetchNextPageError && !list.isFetching;
  // The rows loaded before a failed page stay above its retry.
  const pageFailed = list.isFetchNextPageError && !list.isFetching;
  const footer = (
    <>
      <LoadingMore loading={list.isFetchingNextPage} label="Loading more threads" />
      {pageFailed && <ThreadsExplorer.LoadMoreError onRetry={list.fetchNextPage} />}
      {canLoadMore && <ThreadsExplorer.LoadMore onLoadMore={list.fetchNextPage} />}
    </>
  );

  const threadsList = (
    <ThreadsExplorer.List>
      <ThreadsExplorer.ListHeader />
      <ThreadsExplorer.ListEmpty />
      <ThreadsExplorer.ListRows />
      {footer}
    </ThreadsExplorer.List>
  );

  return (
    <ThreadsExplorer
      capabilities={capabilities}
      filters={filters}
      columns={columns.preferences}
      onColumnsChange={columns.setPreferences}
      selectedThreadId={selectedThreadId}
      onSelectedThreadChange={onSelectedThreadChange}
      threads={list.threads}
    >
      <ThreadsExplorer.Body
        toolbar={
          <>
            {urlState && <ThreadsSavedViews urlState={urlState} columns={columns} />}
            <ActionRow>
              <ActionRow.Start>
                <ThreadsExplorer.FilterBar fields={fields} timeRangeDisabled={list.isLoading} />
              </ActionRow.Start>
              <ActionRow.End>
                {columnsMenu.isLoading ? (
                  <ColumnsMenuSkeleton />
                ) : (
                  <ThreadsExplorer.ColumnsMenu support={columnsMenu.data} />
                )}
              </ActionRow.End>
            </ActionRow>
          </>
        }
        fallback={
          list.isError &&
          !list.isFetchNextPageError && (
            <ThreadsExplorer.ListError sessionExpired={<SessionExpired />} error={list.error} />
          )
        }
      >
        {list.isLoading ? <ThreadsExplorer.ListSkeleton /> : threadsList}
      </ThreadsExplorer.Body>
    </ThreadsExplorer>
  );
}

/** The threads page's saved views, from the host's store; nothing without one. */
function ThreadsSavedViews({
  urlState,
  columns,
}: {
  urlState: ObservabilityListUrlState;
  columns: SavedViewColumnsControl;
}) {
  const store = useHostSavedViewRecords('threads');
  const views = useObservabilitySavedViews({ page: 'threads', store, ...urlState, columns });
  if (!views) return null;
  return <ObservabilitySavedViews page="threads" views={views} />;
}
