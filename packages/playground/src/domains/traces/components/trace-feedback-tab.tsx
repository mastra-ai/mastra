import type { CommentVariant } from '@mastra/playground-ui/components/Comment';
import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import {
  FeedbackThread,
  FeedbackThreadError,
  FeedbackThreadSkeleton,
} from '@mastra/playground-ui/domains/traces/components/feedback-thread';

import { useUpdateFeedbackReviewStatus } from '@mastra/react/hooks/feedback';
import { useCreateFeedback, useDeleteFeedback, useTraceFeedback } from '@mastra/react/hooks/traces';
import { keepPreviousData } from '@tanstack/react-query';
import { useState } from 'react';

type TraceFeedbackTabProps = {
  traceId: string;
  feedbackOptions?: FeedbackOptions;
  /** Comment layout variant — forwarded to `FeedbackThread`. */
  variant?: CommentVariant;
};

/**
 * Trace-level feedback (no span). Owns its own pagination: mount it with a `key`
 * on the trace id so a page index never leaks across traces.
 */
export function TraceFeedbackTab({ traceId, variant, feedbackOptions }: TraceFeedbackTabProps) {
  const [page, setPage] = useState(0);
  // Holds the shown page, and the composer's draft with it, while the next page loads.
  const feedback = useTraceFeedback({
    traceId,
    page,
    queryOptions: { enabled: !!traceId, placeholderData: keepPreviousData },
  });
  const create = useCreateFeedback({
    traceId,
    contextMode: feedbackOptions?.contextMode,
    feedbackUserId: feedbackOptions?.feedbackUserId,
  });
  const remove = useDeleteFeedback({ traceId });
  const updateReviewStatus = useUpdateFeedbackReviewStatus();

  if (feedback.isLoading) return <FeedbackThreadSkeleton variant={variant} />;
  if (feedback.error) return <FeedbackThreadError />;
  if (!feedback.data) return null;

  return (
    <FeedbackThread
      feedbackData={feedback.data}
      onPageChange={setPage}
      onSubmit={text => create.mutateAsync({ text })}
      onDelete={feedbackOptions?.allowDelete === false ? undefined : feedbackId => remove.mutateAsync({ feedbackId })}
      variant={variant}
      onMarkReviewed={
        feedbackOptions?.allowReview === false
          ? undefined
          : feedbackId => updateReviewStatus.mutateAsync({ feedbackId, reviewStatus: 'reviewed' })
      }
    />
  );
}
