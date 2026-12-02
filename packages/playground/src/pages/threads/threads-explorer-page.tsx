import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { useObservabilityListFilters } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import {
  readThreadSelection,
  withThreadSelection,
} from '@mastra/playground-ui/domains/observability/observability-selection-params';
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
import { useFeedbackAvailable, useTraceQueryAvailable } from '@mastra/react/hooks/capabilities';
import { useNavigate, useSearchParams } from 'react-router';
import { ThreadsSavedViews } from './threads-saved-views';
import { TraceThreadPanel } from '@/domains/traces/components/trace-thread-panel';
import { traceScoreLink } from '@/lib/app-routing';

/**
 * The threads explorer as Studio composes it: the page loads the threads, the filter fields and the columns
 * picker's support through the Mastra client, and picks the list's skeleton or error until its records
 * arrive. The open thread, time range, filters and sort live in the URL, so they survive a reload and can be
 * shared.
 */
export function ThreadsExplorerPage({ capabilities }: { capabilities: GetObservabilityCapabilitiesResponse }) {
  const navigate = useNavigate();
  const withQueryTrace = useTraceQueryAvailable().enabled;
  const withFeedback = useFeedbackAvailable().enabled;
  const [searchParams, setSearchParams] = useSearchParams();
  const urlState = { searchParams, setSearchParams };
  const selectedThreadId = readThreadSelection(searchParams);
  const selectThread = (threadId: string | undefined) =>
    setSearchParams(current => withThreadSelection(current, threadId), { replace: true });

  const filters = useObservabilityListFilters(urlState);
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
            <>
              <ThreadsSavedViews urlState={urlState} columns={columns} />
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
      <TraceThreadPanel
        open={!!selectedThreadId}
        threadId={selectedThreadId ?? ''}
        depth={1}
        closeLabel="Close"
        withQueryTrace={withQueryTrace}
        withFeedback={withFeedback}
        onOpenScore={(traceId, scoreId) => navigate(traceScoreLink(traceId, scoreId))}
        onClose={() => selectThread(undefined)}
      />
    </>
  );
}
