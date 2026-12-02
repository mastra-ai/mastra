import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useThreadsFilterBarFields } from '../../hooks/use-threads-filter-bar-fields';
import { useThreadsListSource } from '../../hooks/use-threads-list-source';
import { buildThreadsListQuery, resolveThreadsSupport } from '../../threads-list-request';
import { ThreadsExplorer } from '../threads-explorer';
import { useObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { ObservabilityListUrlState } from '@/domains/observability/hooks/use-observability-list-filters';
import { useObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { SavedViewColumnsControl } from '@/domains/observability/saved-views';
import { ColumnsMenuSkeleton } from '@/domains/traces/components/columns-menu';
import { TracesPageSkeleton } from '@/domains/traces/components/traces-page-skeleton';
import { useColumnsMenuSupport } from '@/domains/traces/hooks/use-columns-menu-support';
import { useTraceColumnPreferences } from '@/domains/traces/hooks/use-trace-column-preferences';
import { ActionRow } from '@/ds/components/ActionRow';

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
  if (isLoading) {
    return (
      <>
        <h1 className="sr-only">Threads</h1>
        <TracesPageSkeleton />
      </>
    );
  }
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
  const columns = useTraceColumnPreferences({ scope: 'threads' });
  const list = useThreadsListSource({
    query: buildThreadsListQuery(filters, resolveThreadsSupport(capabilities)),
    rolling: filters.rolling,
    fixedStart: filters.datePreset === 'custom',
  });
  const fields = useThreadsFilterBarFields();
  const columnsMenu = useColumnsMenuSupport({ scope: 'threads' });

  // A refresh in flight waits: a next-page request would cancel it.
  const footer = list.isFetchingNextPage ? (
    <ThreadsExplorer.LoadingMore />
  ) : (
    list.hasNextPage && !list.isFetching && <ThreadsExplorer.LoadMore onLoadMore={list.fetchNextPage} />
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
          </>
        }
        fallback={list.isError && <ThreadsExplorer.ListError error={list.error} />}
      >
        {list.isLoading ? <ThreadsExplorer.ListSkeleton /> : <ThreadsExplorer.List footer={footer} />}
      </ThreadsExplorer.Body>
    </ThreadsExplorer>
  );
}

function ThreadsSavedViews({
  urlState,
  columns,
}: {
  urlState: ObservabilityListUrlState;
  columns: SavedViewColumnsControl;
}) {
  const views = useObservabilitySavedViews({ page: 'threads', ...urlState, columns });
  if (!views) return null;
  return <ThreadsExplorer.SavedViews views={views} />;
}
