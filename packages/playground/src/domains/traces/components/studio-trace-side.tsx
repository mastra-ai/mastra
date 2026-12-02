import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { getTraceThreadId } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import { useTraceSpanScores } from '@mastra/react/hooks/scores';
import { useTraceFeedback } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { useFullTrace } from '../hooks/use-full-trace';

export interface StudioTraceSideProps {
  /** The Messages view, e.g. `StudioTraceMessages`; offered only when the trace is an agent turn on a thread. */
  messages?: ReactNode;
  /** The Feedback view, e.g. `OpenTraceFeedback`; its count loads with it. */
  feedback?: ReactNode;
  /** The Scores view, e.g. `OpenTraceScores`; offered once the root span is known, its count loads with it. */
  scores?: ReactNode;
  /** At the end of the tab row, e.g. "Open full thread". */
  actions?: ReactNode;
}

/**
 * The column next to the spans, with the views the host hands it and their counts. Its skeleton until the
 * trace lands, so the first tab doesn't flip once the messages show.
 */
export function StudioTraceSide({ messages, feedback, scores, actions }: StudioTraceSideProps) {
  const { traceId, rootSpan, anchorSpanId } = useTracePanel();
  const trace = useFullTrace();
  const rootSpanId = rootSpan?.spanId;
  const isThreadTurn = !!getTraceThreadId(rootSpan, anchorSpanId);
  // Tab counts; the views re-use these first-page queries through React Query's cache.
  const feedbackPage = useTraceFeedback({ traceId, queryOptions: { enabled: !!feedback && !!traceId } });
  const scoresPage = useTraceSpanScores({
    traceId,
    spanId: rootSpanId,
    // The Scores view asks for its first page with `page: 0`: the same key, so one request serves both.
    page: 0,
    queryOptions: { enabled: !!scores && !!traceId && !!rootSpanId },
  });

  if (trace.isLoading) return <TracePanel.SideSkeleton />;

  return (
    <TracePanel.Side actions={actions}>
      {messages && isThreadTurn && <TracePanel.SideView value="messages">{messages}</TracePanel.SideView>}
      {feedback && (
        <TracePanel.SideView value="feedback" count={feedbackPage.data?.pagination?.total}>
          {feedback}
        </TracePanel.SideView>
      )}
      {scores && rootSpanId && (
        <TracePanel.SideView value="scores" count={scoresPage.data?.pagination?.total}>
          {scores}
        </TracePanel.SideView>
      )}
    </TracePanel.Side>
  );
}
