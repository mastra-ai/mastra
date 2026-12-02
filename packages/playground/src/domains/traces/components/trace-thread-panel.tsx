import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { TraceThreadPanelView } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import type { TraceThreadPanelViewProps } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import { useState } from 'react';
import { ThreadViewByTrace } from './thread-view-by-trace';

export interface TraceThreadPanelProps extends Omit<TraceThreadPanelViewProps, 'hasSelectedSpan' | 'children'> {
  withQueryTrace: boolean;
  withFeedback: boolean;
  feedbackOptions?: FeedbackOptions;
  onOpenScore: (traceId: string, scoreId: string) => void;
}

/**
 * Studio's full-thread drawer: {@link TraceThreadPanelView} around a {@link ThreadViewByTrace} fed through
 * the Mastra client. Every turn as traces, opened on the latest one.
 */
export function TraceThreadPanel({
  threadId,
  withQueryTrace,
  withFeedback,
  feedbackOptions,
  onOpenScore,
  ...props
}: TraceThreadPanelProps) {
  // Like the trace panel: the drawer only takes the full frame while a span detail is open.
  const [hasSelectedSpan, setHasSelectedSpan] = useState(false);
  return (
    <TraceThreadPanelView {...props} threadId={threadId} hasSelectedSpan={hasSelectedSpan}>
      {threadId ? (
        <ThreadViewByTrace
          threadId={threadId}
          withQueryTrace={withQueryTrace}
          withFeedback={withFeedback}
          feedbackOptions={feedbackOptions}
          onOpenScore={onOpenScore}
          onSelectedSpanChange={selected => setHasSelectedSpan(selected !== null)}
        />
      ) : null}
    </TraceThreadPanelView>
  );
}
