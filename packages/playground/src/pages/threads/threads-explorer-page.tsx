import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';
import { useObservabilityListFilters } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import {
  readThreadSelection,
  withThreadSelection,
} from '@mastra/playground-ui/domains/observability/observability-selection-params';
import { ThreadsExplorer } from '@mastra/playground-ui/domains/threads/components/threads-explorer';
import { useThreadsFilterBarFields } from '@mastra/playground-ui/domains/threads/hooks/use-threads-filter-bar-fields';
import { useThreadsListRequest } from '@mastra/playground-ui/domains/threads/hooks/use-threads-list-request';
import { ColumnsMenuSkeleton } from '@mastra/playground-ui/domains/traces/components/columns-menu';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import { useFeedbackAvailable } from '@mastra/react/hooks/capabilities';
import {
  useEntityNames,
  useEnvironments,
  useThreadsListSource,
  useTraceColumnPreferencesStorageKey,
  useTraceColumnsSupport,
} from '@mastra/react/hooks/traces';
import { useNavigate, useSearchParams } from 'react-router';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { TraceFeedbackTab } from '@/domains/traces/components/trace-feedback-tab';
import { TraceThreadPanel } from '@/domains/traces/components/trace-thread-panel';
import { traceScoreLink } from '@/lib/app-routing';

/**
 * The threads explorer as Studio composes it: the page loads the threads, the filter fields and the columns
 * picker's support through the Mastra client, and picks each part's skeleton or error until its records
 * arrive. The open thread, time range, filters and sort live in the URL, so they survive a reload and can be
 * shared; the open thread shows in a drawer.
 */
export function ThreadsExplorerPage({ capabilities }: { capabilities: GetObservabilityCapabilitiesResponse }) {
  const withFeedback = useFeedbackAvailable().enabled;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedThreadId = readThreadSelection(searchParams);
  const selectThread = (threadId: string | undefined) =>
    setSearchParams(current => withThreadSelection(current, threadId), { replace: true });

  const filters = useObservabilityListFilters({ searchParams, setSearchParams });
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
    <>
      <ThreadsExplorer
        capabilities={capabilities}
        filters={filters}
        columns={columns.preferences}
        onColumnsChange={columns.setPreferences}
        selectedThreadId={selectedThreadId}
        onSelectedThreadChange={selectThread}
        threads={list.threads}
      >
        <ThreadsExplorer.Body
          toolbar={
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
          }
          fallback={
            list.isError &&
            !list.isFetchNextPageError && (
              <ThreadsExplorer.ListError sessionExpired={<StudioSessionExpired />} error={list.error} />
            )
          }
        >
          {list.isLoading ? <ThreadsExplorer.ListSkeleton /> : threadsList}
        </ThreadsExplorer.Body>
      </ThreadsExplorer>
      <TraceThreadPanel
        open={!!selectedThreadId}
        threadId={selectedThreadId ?? ''}
        depth={1}
        closeLabel="Close"
        turnFeedback={
          withFeedback ? traceId => <TraceFeedbackTab key={traceId} traceId={traceId} variant="thread" /> : undefined
        }
        onOpenScore={(traceId, scoreId) => navigate(traceScoreLink(traceId, scoreId))}
        onClose={() => selectThread(undefined)}
      />
    </>
  );
}
