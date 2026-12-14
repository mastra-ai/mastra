import { FeedbackThread } from '@mastra/playground-ui/domains/traces/components/feedback-thread';
import { useCreateFeedback } from '@mastra/react/hooks/traces';
import { TurnFeedbackList } from './turn-feedback-list';

/**
 * A turn's trace-level feedback: the composer, and the trace's page of feedback below it, read through
 * `list_feedback`. Mount it with a `key` on the trace id so a page index never leaks across turns.
 */
export function TurnFeedback({ traceId }: { traceId: string }) {
  const create = useCreateFeedback({ traceId });
  return (
    <FeedbackThread variant="thread">
      <FeedbackThread.Composer onSubmit={text => create.mutateAsync({ text })} />
      <TurnFeedbackList traceId={traceId} />
    </FeedbackThread>
  );
}
