import {
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { TraceThreadPanelView } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import { useThreadTraceSpans } from '@mastra/playground-ui/domains/traces/hooks/use-thread-trace-spans';
import type { ThreadTurnSpans } from '@mastra/playground-ui/domains/traces/hooks/use-thread-trace-spans';
import { useTracesListSource } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-source';
import { useSpanDetail } from '@mastra/react/hooks/traces';
import { useState } from 'react';

// `query_traces` requires a time range; start at the epoch so it covers the whole thread.
const THREAD_WINDOW_FROM = new Date(0).toISOString();
const PAGE_SIZE = 3;

/**
 * The open thread, in a drawer next to the thread list: its turns as traces, latest page first, loaded
 * through the built-in MCP server's tools. The thread parts never fetch; this app loads what they draw.
 */
export function ThreadDrawer({ threadId, onClose }: { threadId: string | undefined; onClose: () => void }) {
  // The drawer takes the full frame while a span detail is open.
  const [hasSelectedSpan, setHasSelectedSpan] = useState(false);

  return (
    <TraceThreadPanelView
      open={!!threadId}
      threadId={threadId ?? ''}
      depth={1}
      closeLabel="Close"
      hasSelectedSpan={hasSelectedSpan}
      onClose={onClose}
    >
      {threadId && (
        <ThreadTurns
          // A span opened in one thread means nothing in the next one.
          key={threadId}
          threadId={threadId}
          onSelectedSpanChange={selected => setHasSelectedSpan(!!selected)}
        />
      )}
    </TraceThreadPanelView>
  );
}

type ThreadTurnsProps = {
  threadId: string;
  onSelectedSpanChange: (selected: ThreadTraceSelectedSpan | null) => void;
};

/** The thread's turns: its skeleton until the first page lands, why it failed, or the turns. */
function ThreadTurns({ threadId, onSelectedSpanChange }: ThreadTurnsProps) {
  const { rows, isLoading, error, hasNextPage, isFetchingNextPage, fetchNextPage } = useTracesListSource({
    autoRefetch: false,
    withQueryTrace: true,
    limit: PAGE_SIZE,
    query: now => ({
      timeRange: { from: THREAD_WINDOW_FROM, to: now.toISOString() },
      where: { op: 'eq', left: { path: 'threadId' }, right: { literal: threadId } },
      orderBy: [{ field: 'startedAt', direction: 'desc' }],
    }),
  });

  if (error) return <ThreadTrace.Error error={error} />;
  if (isLoading) return <ThreadTrace.Skeleton withFeedback={false} />;
  if (rows.length === 0) return <ThreadTrace.Empty />;

  return (
    <LoadedTurns
      // Pages come newest first; the conversation reads oldest first.
      traceIds={rows.map(trace => trace.traceId).reverse()}
      onLoadOlder={() => {
        if (hasNextPage && !isFetchingNextPage) fetchNextPage();
      }}
      onSelectedSpanChange={onSelectedSpanChange}
    />
  );
}

type LoadedTurnsProps = Pick<ThreadTurnsProps, 'onSelectedSpanChange'> & {
  traceIds: string[];
  onLoadOlder: () => void;
};

/** Each turn's spans, and the record of the span the reader opens. */
function LoadedTurns({ traceIds, onLoadOlder, onSelectedSpanChange }: LoadedTurnsProps) {
  const turns = useThreadTraceSpans(traceIds);
  const [selectedSpan, setSelectedSpan] = useState<ThreadTraceSelectedSpan | null>(null);
  const detail = useSpanDetail({
    traceId: selectedSpan?.traceId,
    spanId: selectedSpan?.spanId,
    queryOptions: { enabled: !!selectedSpan },
  });

  return (
    <ThreadTrace
      traceIds={traceIds}
      selectedSpan={selectedSpan}
      onSelectedSpanChange={selected => {
        setSelectedSpan(selected);
        onSelectedSpanChange(selected);
      }}
      onLoadOlder={onLoadOlder}
      spanDetail={
        <ThreadTrace.SpanDetail
          span={detail.data?.span}
          fallback={detail.isLoading ? <SpanDataPanelSkeleton /> : <SpanDataPanelNotFound />}
        />
      }
    >
      {turns.map((turn, index) => (
        <ThreadTrace.Row
          key={turn.traceId}
          traceId={turn.traceId}
          label={`Turn ${index + 1}`}
          messages={<TurnMessages turn={turn} />}
          spans={turn.spans ? <ThreadTrace.Spans spans={turn.spans} /> : <ThreadTrace.SpansSkeleton />}
        />
      ))}
    </ThreadTrace>
  );
}

function TurnMessages({ turn }: { turn: ThreadTurnSpans }) {
  if (turn.error) return <ThreadTrace.TurnMessagesError error={turn.error} />;
  if (!turn.spans) return <ThreadTrace.TurnMessagesSkeleton />;
  return <ThreadTrace.TurnMessages spans={turn.spans} />;
}
