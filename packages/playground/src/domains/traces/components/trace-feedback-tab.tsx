import type { CommentVariant } from '@mastra/playground-ui/components/Comment';
import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { FeedbackThread } from '@mastra/playground-ui/domains/traces/components/feedback-thread';
import { useCreateFeedback } from '@mastra/react/hooks/traces';
import { TraceFeedbackList } from './trace-feedback-list';

type TraceFeedbackTabProps = {
  traceId: string;
  feedbackOptions?: FeedbackOptions;
  /** Comment layout variant — forwarded to `FeedbackThread`. */
  variant?: CommentVariant;
};

/**
 * Trace-level feedback (no span): the composer, and the trace's page of feedback below it. Mount it with
 * a `key` on the trace id so a page index never leaks across traces.
 */
export function TraceFeedbackTab({ traceId, variant, feedbackOptions }: TraceFeedbackTabProps) {
  const create = useCreateFeedback({
    traceId,
    contextMode: feedbackOptions?.contextMode,
    feedbackUserId: feedbackOptions?.feedbackUserId,
  });
  return (
    <FeedbackThread variant={variant}>
      <FeedbackThread.Composer onSubmit={text => create.mutateAsync({ text })} />
      <TraceFeedbackList traceId={traceId} feedbackOptions={feedbackOptions} />
    </FeedbackThread>
  );
}
