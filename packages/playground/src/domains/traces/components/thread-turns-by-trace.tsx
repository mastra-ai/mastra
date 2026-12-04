import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { ThreadTrace, ThreadTraceSkeleton } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useTracesListSource } from '@mastra/react/hooks/traces';
import type { UseTracesListSourceArgs } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { LoadedThread } from './loaded-thread';
import type { ThreadViewByTraceProps } from './thread-view-by-trace';

// `queryTraces` requires a time range; start at the epoch so it covers the whole thread, like the legacy endpoint.
const THREAD_WINDOW_FROM = new Date(0).toISOString();

export type ThreadTurnsByTraceProps = ThreadViewByTraceProps & {
  /** Lists the thread through the trace-query API; `false` falls back to `listTracesLight`. */
  withQueryTrace: boolean;
};

/** The thread's turns, listed through the endpoint the store supports. */
export function ThreadTurnsByTrace({
  threadId,
  withQueryTrace,
  turnFeedback,
  onSelectedSpanChange,
  onOpenScore,
  pageSize = 3,
}: ThreadTurnsByTraceProps) {
  const legacyFilters = useMemo<UseTracesListSourceArgs['legacyFilters']>(() => ({ threadId }), [threadId]);
  const {
    data: traces = [],
    isLoading,
    isPlaceholderData,
    error,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  } = useTracesListSource({
    autoRefetch: false,
    withQueryTrace,
    legacyFilters,
    limit: pageSize,
    query: now => ({
      timeRange: {
        from: THREAD_WINDOW_FROM,
        to: now.toISOString(),
      },
      where: { op: 'eq', left: { path: 'threadId' }, right: { literal: threadId } },
      orderBy: [{ field: 'startedAt', direction: 'desc' }],
    }),
  });

  // A failed older page keeps the turns already shown and says so above them, with a retry.
  const firstPageFailed = !!error && traces.length === 0;
  if (firstPageFailed) return <ThreadTrace.Error sessionExpired={<SessionExpired />} error={error} />;
  const olderTurnsFailed = !!error && !isFetchingNextPage;
  // Placeholder rows belong to the previous thread: they never reach the view.
  if (isLoading || isPlaceholderData) return <ThreadTraceSkeleton withFeedback={!!turnFeedback} />;

  return (
    <LoadedThread
      // A span opened in one thread means nothing in the next one.
      key={threadId}
      // Pages come newest first; the conversation reads oldest first.
      traceIds={traces.map(trace => trace.traceId).reverse()}
      onLoadOlder={() => {
        if (hasNextPage && !isFetchingNextPage) fetchNextPage();
      }}
      olderTurns={olderTurnsFailed && <ThreadTrace.OlderTurnsError onRetry={fetchNextPage} />}
      onSelectedSpanChange={onSelectedSpanChange}
      turnFeedback={turnFeedback}
      onOpenScore={onOpenScore}
    />
  );
}
