import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { getTraceThreadId } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import { useTraceFeedback } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { useFullTrace } from '../hooks/use-full-trace';

export interface StudioTraceSideProps {
  /** The Messages view, e.g. `StudioTraceMessages`; offered only when the trace is an agent turn on a thread. */
  messages?: ReactNode;
  /** The Feedback view, e.g. `OpenTraceFeedback`; its count loads with it. */
  feedback?: ReactNode;
  /** At the end of the tab row, e.g. "Open full thread". */
  actions?: ReactNode;
}

/**
 * The column next to the spans, with the views the host hands it and their counts. Its skeleton until the
 * trace lands, so the first tab doesn't flip once the messages show.
 */
export function StudioTraceSide({ messages, feedback, actions }: StudioTraceSideProps) {
  const { traceId, rootSpan, anchorSpanId } = useTracePanel();
  const trace = useFullTrace();
  const isThreadTurn = !!getTraceThreadId(rootSpan, anchorSpanId);
  // The Feedback tab count; the view re-uses this first-page query through React Query's cache.
  const feedbackPage = useTraceFeedback({ traceId, queryOptions: { enabled: !!feedback && !!traceId } });

  if (trace.isLoading) return <TracePanel.SideSkeleton />;

  return (
    <TracePanel.Side actions={actions}>
      {messages && isThreadTurn && <TracePanel.SideView value="messages">{messages}</TracePanel.SideView>}
      {feedback && (
        <TracePanel.SideView value="feedback" count={feedbackPage.data?.pagination?.total}>
          {feedback}
        </TracePanel.SideView>
      )}
    </TracePanel.Side>
  );
}
