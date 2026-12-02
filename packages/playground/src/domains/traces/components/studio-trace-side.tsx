import { TraceScoresList } from '@mastra/playground-ui/domains/scores/components/trace-scores-list';
import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { getTraceThreadId } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import { useTraceSpanScores } from '@mastra/react/hooks/scores';
import { useTraceFeedback } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { useFullTrace } from '../hooks/use-full-trace';
import { StudioTraceMessages } from './studio-trace-messages';
import { TraceFeedbackTab } from './trace-feedback-tab';

export interface StudioTraceSideProps {
  /** Shows the Messages view when the trace is an agent turn on a thread. */
  withMessages?: boolean;
  onHighlightSpans?: (spanIds: string[]) => void;
  /** Shows the Feedback view and loads the trace's feedback. */
  withFeedback?: boolean;
  feedbackOptions?: FeedbackOptions;
  /** Opens a score of the Scores view; the app owns routing. Without it, the column shows no Scores view. */
  onScoreSelect?: (scoreId: string) => void;
  /** At the end of the tab row, e.g. "Open full thread". */
  actions?: ReactNode;
}

/**
 * The column next to the spans: the trace's messages, its feedback and the root span's scores, with their
 * counts. Its skeleton until the trace lands, so the first tab doesn't flip once the messages show.
 */
export function StudioTraceSide({
  withMessages = false,
  onHighlightSpans,
  withFeedback = false,
  feedbackOptions,
  onScoreSelect,
  actions,
}: StudioTraceSideProps) {
  const { traceId, rootSpan, anchorSpanId } = useTracePanel();
  const trace = useFullTrace();
  const rootSpanId = rootSpan?.spanId;
  const hasMessages = withMessages && !!getTraceThreadId(rootSpan, anchorSpanId);
  // Tab badge counts; the tab bodies re-use these first-page queries through React Query's cache.
  const { data: feedback } = useTraceFeedback({ traceId, queryOptions: { enabled: withFeedback && !!traceId } });
  const { data: scores } = useTraceSpanScores({
    traceId,
    spanId: rootSpanId,
    queryOptions: { enabled: !!onScoreSelect && !!traceId && !!rootSpanId },
  });

  if (trace.isLoading) return <TracePanel.SideSkeleton />;

  return (
    <TracePanel.Side
      messages={hasMessages && <StudioTraceMessages onHighlightSpans={onHighlightSpans} />}
      feedback={withFeedback && <TraceFeedbackTab key={traceId} traceId={traceId} feedbackOptions={feedbackOptions} />}
      feedbackCount={withFeedback ? feedback?.pagination?.total : undefined}
      scores={
        onScoreSelect &&
        rootSpanId && <TraceScoresList traceId={traceId} spanId={rootSpanId} onScoreSelect={onScoreSelect} />
      }
      scoresCount={scores?.pagination?.total}
      actions={actions}
    />
  );
}
