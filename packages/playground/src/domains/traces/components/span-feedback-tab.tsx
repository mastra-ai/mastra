import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { FeedbackThread } from '@mastra/playground-ui/domains/traces/components/feedback-thread';
import { useCreateFeedback } from '@mastra/react/hooks/traces';
import { SpanFeedbackList } from './span-feedback-list';

type SpanFeedbackTabProps = {
  traceId: string;
  feedbackOptions?: FeedbackOptions;
  spanId: string;
};

/**
 * Feedback for a single span: the composer, and the span's page of feedback below it. Mount it with a
 * `key` on the trace/span pair so a page index never leaks across spans.
 */
export function SpanFeedbackTab({ traceId, spanId, feedbackOptions }: SpanFeedbackTabProps) {
  const create = useCreateFeedback({
    traceId,
    spanId,
    contextMode: feedbackOptions?.contextMode,
    feedbackUserId: feedbackOptions?.feedbackUserId,
  });
  return (
    <FeedbackThread>
      <FeedbackThread.Composer onSubmit={text => create.mutateAsync({ text })} />
      <SpanFeedbackList traceId={traceId} spanId={spanId} feedbackOptions={feedbackOptions} />
    </FeedbackThread>
  );
}
