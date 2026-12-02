import {
  TracesExplorer,
  useTraceUsageColumns,
  useTracesList,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list-view';
import type { TracesListQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-query';
import { useTracesUsageQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-usage-query';
import { memo } from 'react';
import { StudioTraceErrorDetails } from '@/domains/traces/components/studio-trace-error-details';

type TracesListProps = Pick<TracesListQuery, 'hasNextPage' | 'isFetchingNextPage' | 'fetchNextPage'> & {
  /** A failed page waits for the reader's retry, instead of asking again on every scroll. */
  hasError: boolean;
};

/** A failed row's full error, loaded on hover. Module-level, so the list's props keep their identity. */
const renderErrorDetails = (row: TracesListErrorRow) => <StudioTraceErrorDetails {...row} />;

/** The traces list, with Studio's token and cost usage, its paging and its failed rows' full errors. */
export const TracesList = memo(function TracesList({
  hasNextPage,
  isFetchingNextPage,
  fetchNextPage,
  hasError,
}: TracesListProps) {
  const { rows } = useTracesList();
  // Loaded only while a usage column shows and the store reports metrics.
  const { usageEnabled } = useTraceUsageColumns();
  const usage = useTracesUsageQuery({
    traceIds: (rows ?? []).map(row => row.traceId),
    enabled: usageEnabled && !!rows,
  });

  if (!rows) return <TracesExplorer.ListSkeleton />;

  return (
    <TracesExplorer.List
      usage={usage}
      errorDetails={renderErrorDetails}
      footer={
        <ListFooter
          canLoadMore={hasNextPage && !hasError}
          isFetchingNextPage={isFetchingNextPage}
          fetchNextPage={fetchNextPage}
        />
      }
    />
  );
});

function ListFooter({
  canLoadMore,
  isFetchingNextPage,
  fetchNextPage,
}: Pick<TracesListQuery, 'isFetchingNextPage' | 'fetchNextPage'> & { canLoadMore: boolean }) {
  if (isFetchingNextPage) return <TracesExplorer.LoadingMore />;
  if (canLoadMore) return <TracesExplorer.LoadMore onLoadMore={fetchNextPage} />;
  return null;
}
