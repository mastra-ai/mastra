import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useTracesListSource } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-source';
import type { UseTracesListSourceArgs } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-source';
import { useMemo } from 'react';
import { LoadedThread } from './loaded-thread';

// `queryTraces` requires a time range; start at the epoch so it covers the whole thread, like the legacy endpoint.
const THREAD_WINDOW_FROM = new Date(0).toISOString();

export interface ThreadViewByTraceProps {
  threadId: string;
  /** Lists the thread through the trace-query API; `false` falls back to `listTracesLight`. */
  withQueryTrace: boolean;
  /** Shows the per-trace Feedback tab and fetches its feedback. */
  withFeedback: boolean;
  feedbackOptions?: FeedbackOptions;
  /** Fires when a span detail opens or closes (`null`). */
  onSelectedSpanChange?: (selected: ThreadTraceSelectedSpan | null) => void;
  /** Opens a score from a trace's Scores tab; the app owns routing. */
  onOpenScore: (traceId: string, scoreId: string) => void;
  /** Turns loaded per page: the latest ones on open, then older ones as the reader scrolls up. */
  pageSize?: number;
}

/**
 * Studio's thread view: a `ThreadTrace` composition fed through the Mastra client. Loads the thread's
 * traces page by page (latest first), each turn's spans, and the record of the span the reader opens;
 * a host with its own transport composes `ThreadTrace` the same way with its own data.
 */
export function ThreadViewByTrace({
  threadId,
  withQueryTrace,
  withFeedback,
  feedbackOptions,
  onSelectedSpanChange,
  onOpenScore,
  pageSize = 3,
}: ThreadViewByTraceProps) {
  const legacyFilters = useMemo<UseTracesListSourceArgs['legacyFilters']>(() => ({ threadId }), [threadId]);
  const { rows, isLoading, isPlaceholderData, error, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useTracesListSource({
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
  const firstPageFailed = !!error && rows.length === 0;
  if (firstPageFailed) return <ThreadTrace.Error error={error} />;
  const olderTurnsFailed = !!error && !isFetchingNextPage;
  // Placeholder rows belong to the previous thread: they never reach the view.
  if (isLoading || isPlaceholderData) return <ThreadTrace.Skeleton withFeedback={withFeedback} />;

  return (
    <LoadedThread
      // A span opened in one thread means nothing in the next one.
      key={threadId}
      // Pages come newest first; the conversation reads oldest first.
      traceIds={rows.map(trace => trace.traceId).reverse()}
      onLoadOlder={() => {
        if (hasNextPage && !isFetchingNextPage) fetchNextPage();
      }}
      olderTurns={olderTurnsFailed && <ThreadTrace.OlderTurnsError onRetry={fetchNextPage} />}
      onSelectedSpanChange={onSelectedSpanChange}
      withFeedback={withFeedback}
      feedbackOptions={feedbackOptions}
      onOpenScore={onOpenScore}
    />
  );
}
