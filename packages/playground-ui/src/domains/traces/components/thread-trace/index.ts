import { TraceMessagesSkeleton } from '../trace-messages-skeleton';
import { ThreadTraceRoot } from './thread-trace-root';
import { ThreadTraceRow } from './thread-trace-row';
import { ThreadTraceSpanDetail } from './thread-trace-span-detail';
import { ThreadTraceSpans, ThreadTraceSpansSkeleton } from './thread-trace-spans';
import {
  ThreadTraceEmpty,
  ThreadTraceError,
  ThreadTraceOlderTurnsError,
  ThreadTraceSkeleton,
} from './thread-trace-states';
import { ThreadTraceTraceLink, ThreadTraceTurnMessages, ThreadTraceTurnMessagesError } from './thread-trace-turn';

/**
 * A memory thread rendered as its traces: one row per agent turn (oldest first), with the active view on
 * the left and the span tree on the right. Clicking a span opens the root's `spanDetail` slot beside the
 * turns so the conversation stays readable. Layout parts (`ThreadTrace`, `ThreadTrace.Row`) place named
 * slots; leaf parts draw the data they are given. Nothing fetches, so any transport can feed it, and no part
 * takes a loading or error flag: before the turns are known, render `ThreadTrace.Skeleton`, `ThreadTrace.Empty`
 * or `ThreadTrace.Error` instead; while a turn loads, fill its slots with `ThreadTrace.TurnMessagesSkeleton` and
 * `ThreadTrace.SpansSkeleton` (or `ThreadTrace.TurnMessagesError` when it failed).
 *
 * @example
 * <ThreadTrace
 *   traceIds={ids}
 *   onLoadOlder={fetchOlderPage}
 *   selectedSpan={selected}
 *   onSelectedSpanChange={setSelected}
 *   spanDetail={
 *     <ThreadTrace.SpanDetail span={selectedSpanRecord} fallback={<SpanRecordState />}>
 *       <SpanDataPanel.Tab value="details">
 *         <SpanDataPanel.Details />
 *       </SpanDataPanel.Tab>
 *     </ThreadTrace.SpanDetail>
 *   }
 * >
 *   {turns.map((turn, i) => (
 *     <ThreadTrace.Row
 *       key={turn.traceId}
 *       traceId={turn.traceId}
 *       label={`Turn ${i + 1}`}
 *       link={<ThreadTrace.TraceLink />}
 *       messages={<TurnMessages traceId={turn.traceId} />}
 *       spans={<TurnSpans traceId={turn.traceId} />}
 *     />
 *   ))}
 * </ThreadTrace>
 *
 * // Each slot calls the turn's data hook and picks its state.
 * function TurnMessages({ traceId }) {
 *   const { data, isPending, error } = useTraceSpans({ traceId });
 *   if (isPending) return <ThreadTrace.TurnMessagesSkeleton />;
 *   if (error) return <ThreadTrace.TurnMessagesError error={error} sessionExpired={<SessionExpired />} />;
 *   return <ThreadTrace.TurnMessages spans={data.spans} renderToolCall={renderToolCall} />;
 * }
 */
export const ThreadTrace = Object.assign(ThreadTraceRoot, {
  Row: ThreadTraceRow,
  Spans: ThreadTraceSpans,
  SpansSkeleton: ThreadTraceSpansSkeleton,
  SpanDetail: ThreadTraceSpanDetail,
  TurnMessages: ThreadTraceTurnMessages,
  /** The turn's messages while the host loads its spans: same layout as `TurnMessages` once they arrive. */
  TurnMessagesSkeleton: TraceMessagesSkeleton,
  TurnMessagesError: ThreadTraceTurnMessagesError,
  TraceLink: ThreadTraceTraceLink,
  Skeleton: ThreadTraceSkeleton,
  Empty: ThreadTraceEmpty,
  Error: ThreadTraceError,
  OlderTurnsError: ThreadTraceOlderTurnsError,
});

export { useThreadTrace } from './thread-trace-context';
export type { ThreadTraceContextValue, ThreadTraceHighlight, ThreadTraceSelectedSpan } from './thread-trace-context';
export { useThreadTraceRow } from './thread-trace-row-context';
export type { ThreadTraceRowContextValue } from './thread-trace-row-context';
export { THREAD_TRACE_MESSAGES_TAB } from './thread-trace-row';
export type { ThreadTraceRootProps } from './thread-trace-root';
export type { ThreadTraceRowProps } from './thread-trace-row';
export type { ThreadTraceSpansProps } from './thread-trace-spans';
export type { ThreadTraceSpanDetailProps } from './thread-trace-span-detail';
export type { ThreadTraceErrorProps, ThreadTraceOlderTurnsErrorProps } from './thread-trace-states';
export type {
  ThreadTraceTraceLinkProps,
  ThreadTraceTurnMessagesErrorProps,
  ThreadTraceTurnMessagesProps,
} from './thread-trace-turn';
export { ThreadTraceSkeleton };
