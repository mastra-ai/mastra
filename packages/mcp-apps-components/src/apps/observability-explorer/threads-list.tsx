import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { useObservabilityListFilters } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import { ThreadsExplorer } from '@mastra/playground-ui/domains/threads/components/threads-explorer';
import { useThreadsFilterBarFields } from '@mastra/playground-ui/domains/threads/hooks/use-threads-filter-bar-fields';
import { useThreadsListSource } from '@mastra/playground-ui/domains/threads/hooks/use-threads-list-source';
import {
  buildThreadsListQuery,
  resolveThreadsSupport,
} from '@mastra/playground-ui/domains/threads/threads-list-request';
import { ColumnsMenuSkeleton } from '@mastra/playground-ui/domains/traces/components/columns-menu';
import { useColumnsMenuSupport } from '@mastra/playground-ui/domains/traces/hooks/use-columns-menu-support';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';

/** The threads explorer, its records loaded through the MCP tools; the open thread shows in the tab's drawer. */
export function ThreadsList({
  capabilities,
  selectedThreadId,
  onSelectedThreadChange,
}: {
  capabilities: GetObservabilityCapabilitiesResponse;
  selectedThreadId: string | undefined;
  onSelectedThreadChange: (threadId: string | undefined) => void;
}) {
  const filters = useObservabilityListFilters();
  const columns = useTraceColumnPreferences({ scope: 'threads' });
  const list = useThreadsListSource({
    query: buildThreadsListQuery(filters, resolveThreadsSupport(capabilities)),
    rolling: filters.rolling,
    fixedStart: filters.datePreset === 'custom',
  });
  const fields = useThreadsFilterBarFields();
  const columnsMenu = useColumnsMenuSupport({ scope: 'threads' });
  // A refresh in flight waits: a next-page request would cancel it. The sentinel mounts again once it lands.
  const canLoadMore = list.hasNextPage && !list.isFetching;
  const footer = list.isFetchingNextPage ? (
    <ThreadsExplorer.LoadingMore />
  ) : (
    canLoadMore && <ThreadsExplorer.LoadMore onLoadMore={list.fetchNextPage} />
  );
  const listSlot = list.isLoading ? <ThreadsExplorer.ListSkeleton /> : <ThreadsExplorer.List footer={footer} />;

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
          <ActionRow>
            <ActionRow.Start>
              <ThreadsExplorer.FilterBar fields={fields} />
            </ActionRow.Start>
            <ActionRow.End>
              {columnsMenu.isLoading ? (
                <ColumnsMenuSkeleton />
              ) : (
                <ThreadsExplorer.ColumnsMenu support={columnsMenu.data} />
              )}
            </ActionRow.End>
          </ActionRow>
        }
        fallback={list.isError && <ThreadsExplorer.ListError error={list.error} />}
      >
        {listSlot}
      </ThreadsExplorer.Body>
    </ThreadsExplorer>
  );
}
