import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useFeedbackAvailable } from '@mastra/react/hooks/capabilities';
import { useTracesListSource } from '@mastra/react/hooks/traces';
import { LoadedTurns } from './loaded-turns';

// `query_traces` requires a time range; start at the epoch so it covers the whole thread.
const THREAD_WINDOW_FROM = new Date(0).toISOString();
const PAGE_SIZE = 3;

export type ThreadTurnsProps = {
  threadId: string;
  /** The span whose detail is open (`null`: none). */
  selectedSpan: ThreadTraceSelectedSpan | null;
  onSelectedSpanChange: (selected: ThreadTraceSelectedSpan | null) => void;
};

/** The thread's turns: its skeleton until the first page lands, why it failed, or the turns. */
export function ThreadTurns({ threadId, selectedSpan, onSelectedSpanChange }: ThreadTurnsProps) {
  const {
    data: traces = [],
    isLoading,
    error,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  } = useTracesListSource({
    autoRefetch: false,
    withQueryTrace: true,
    limit: PAGE_SIZE,
    query: now => ({
      timeRange: { from: THREAD_WINDOW_FROM, to: now.toISOString() },
      where: { op: 'eq', left: { path: 'threadId' }, right: { literal: threadId } },
      orderBy: [{ field: 'startedAt', direction: 'desc' }],
    }),
  });
  const withFeedback = useFeedbackAvailable().enabled;

  if (isLoading) return <ThreadTrace.Skeleton withFeedback={withFeedback} />;
  // A failed older page keeps the turns already shown and says so above them, with a retry.
  const firstPageFailed = !!error && traces.length === 0;
  if (firstPageFailed) return <ThreadTrace.Error sessionExpired={<SessionExpired />} error={error} />;
  const olderTurnsFailed = !!error && !isFetchingNextPage;
  if (traces.length === 0) return <ThreadTrace.Empty />;

  return (
    <LoadedTurns
      // Pages come newest first; the conversation reads oldest first.
      traceIds={traces.map(trace => trace.traceId).reverse()}
      onLoadOlder={() => {
        if (hasNextPage && !isFetchingNextPage) fetchNextPage();
      }}
      olderTurns={olderTurnsFailed && <ThreadTrace.OlderTurnsError onRetry={fetchNextPage} />}
      selectedSpan={selectedSpan}
      onSelectedSpanChange={onSelectedSpanChange}
    />
  );
}
