import { TraceThreadPanelView } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import type { TraceThreadPanelViewProps } from '@mastra/playground-ui/domains/traces/components/trace-thread-panel-view';
import { useState } from 'react';
import { ThreadViewByTrace } from './thread-view-by-trace';
import type { ThreadViewByTraceProps } from './thread-view-by-trace';

export interface TraceThreadPanelProps
  extends
    Omit<TraceThreadPanelViewProps, 'hasSelectedSpan' | 'children'>,
    Pick<ThreadViewByTraceProps, 'turnFeedback' | 'onOpenScore'> {}

/**
 * Studio's full-thread drawer: {@link TraceThreadPanelView} around a {@link ThreadViewByTrace} fed through
 * the Mastra client. Every turn as traces, opened on the latest one.
 */
export function TraceThreadPanel({ threadId, turnFeedback, onOpenScore, ...props }: TraceThreadPanelProps) {
  // Like the trace panel: the drawer only takes the full frame while a span detail is open.
  const [hasSelectedSpan, setHasSelectedSpan] = useState(false);
  return (
    <TraceThreadPanelView {...props} threadId={threadId} hasSelectedSpan={hasSelectedSpan}>
      {threadId ? (
        <ThreadViewByTrace
          threadId={threadId}
          turnFeedback={turnFeedback}
          onOpenScore={onOpenScore}
          onSelectedSpanChange={selected => setHasSelectedSpan(selected !== null)}
        />
      ) : null}
    </TraceThreadPanelView>
  );
}
