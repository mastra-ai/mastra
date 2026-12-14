import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { useObservabilityListFilters } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import { ThreadsExplorer } from '@mastra/playground-ui/domains/threads/components/threads-explorer';
import { useThreadsFilterBarFields } from '@mastra/playground-ui/domains/threads/hooks/use-threads-filter-bar-fields';
import { useThreadsListRequest } from '@mastra/playground-ui/domains/threads/hooks/use-threads-list-request';
import { ColumnsMenuSkeleton } from '@mastra/playground-ui/domains/traces/components/columns-menu';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import {
  useEntityNames,
  useEnvironments,
  useThreadsListSource,
  useTraceColumnPreferencesStorageKey,
  useTraceColumnsSupport,
} from '@mastra/react/hooks/traces';

export type ThreadsListProps = {
  capabilities: GetObservabilityCapabilitiesResponse;
  selectedThreadId: string | undefined;
  onSelectedThreadChange: (threadId: string | undefined) => void;
};

/** The threads explorer, its records loaded through the MCP tools; the tab shows the open thread in a drawer. */
export function ThreadsList({ capabilities, selectedThreadId, onSelectedThreadChange }: ThreadsListProps) {
  const filters = useObservabilityListFilters();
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
  // A refresh in flight waits: a next-page request would cancel it. The sentinel mounts again once it lands.
  const canLoadMore = list.hasNextPage && !list.isFetchNextPageError && !list.isFetching;
  // The rows loaded before a failed page stay above its retry.
  const pageFailed = list.isFetchNextPageError && !list.isFetching;
  const footer = (
    <>
      {list.isFetchingNextPage && <ThreadsExplorer.LoadingMore />}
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
  const listSlot = list.isLoading ? <ThreadsExplorer.ListSkeleton /> : threadsList;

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
          <div className="flex items-center justify-between gap-2">
            <ThreadsExplorer.FilterBar fields={fields} timeRangeDisabled={list.isLoading} />
            {columnsMenu.isLoading ? (
              <ColumnsMenuSkeleton />
            ) : (
              <ThreadsExplorer.ColumnsMenu support={columnsMenu.data} />
            )}
          </div>
        }
        fallback={
          list.isError &&
          !list.isFetchNextPageError && (
            <ThreadsExplorer.ListError sessionExpired={<SessionExpired />} error={list.error} />
          )
        }
      >
        {listSlot}
      </ThreadsExplorer.Body>
    </ThreadsExplorer>
  );
}
