import {
  SpanDataPanelError,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { ThreadTrace, useThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { TraceThreadPanelView } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import { useTracesListSource } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-source';
import { useSpanDetail, useTraceSpans } from '@mastra/react/hooks/traces';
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

  if (isLoading) return <ThreadTrace.Skeleton withFeedback={false} />;
  if (error) return <ThreadTrace.Error error={error} />;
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

/** The thread's turns: each turn's slots and the open span's detail load what they draw. */
function LoadedTurns({ traceIds, onLoadOlder, onSelectedSpanChange }: LoadedTurnsProps) {
  const [selectedSpan, setSelectedSpan] = useState<ThreadTraceSelectedSpan | null>(null);
  return (
    <ThreadTrace
      traceIds={traceIds}
      selectedSpan={selectedSpan}
      onSelectedSpanChange={selected => {
        setSelectedSpan(selected);
        onSelectedSpanChange(selected);
      }}
      onLoadOlder={onLoadOlder}
      spanDetail={<ThreadSpanDetail />}
    >
      {traceIds.map((traceId, index) => (
        <ThreadTrace.Row
          key={traceId}
          traceId={traceId}
          label={`Turn ${index + 1}`}
          messages={<TurnMessages traceId={traceId} />}
          spans={<TurnSpans traceId={traceId} />}
        />
      ))}
    </ThreadTrace>
  );
}

function TurnMessages({ traceId }: { traceId: string }) {
  const { data, isLoading, error } = useTraceSpans({ traceId, passive: true });
  if (isLoading) return <ThreadTrace.TurnMessagesSkeleton />;
  if (error) return <ThreadTrace.TurnMessagesError error={error} />;
  if (!data) return null;
  return <ThreadTrace.TurnMessages spans={data.spans} />;
}

/** A turn's span tree; the messages next to it say why when its spans failed. */
function TurnSpans({ traceId }: { traceId: string }) {
  const { data, isLoading } = useTraceSpans({ traceId, passive: true });
  if (isLoading) return <ThreadTrace.SpansSkeleton />;
  if (!data) return null;
  return <ThreadTrace.Spans spans={data.spans} />;
}

/** The span the reader opened, through `get_span`. */
function ThreadSpanDetail() {
  const { selected } = useThreadTrace();
  const detail = useSpanDetail({
    traceId: selected?.traceId,
    spanId: selected?.spanId,
    queryOptions: { enabled: !!selected },
  });
  // Same part in every branch, so the column (and its open tab) stays mounted while the record loads.
  if (detail.isLoading) return <ThreadTrace.SpanDetail fallback={<SpanDataPanelSkeleton />} />;
  if (detail.error) return <ThreadTrace.SpanDetail fallback={<SpanDataPanelError error={detail.error} />} />;
  return <ThreadTrace.SpanDetail span={detail.data?.span} />;
}
