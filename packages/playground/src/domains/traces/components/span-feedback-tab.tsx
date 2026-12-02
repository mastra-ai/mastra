import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import {
  FeedbackThread,
  FeedbackThreadError,
  FeedbackThreadSkeleton,
} from '@mastra/playground-ui/domains/traces/components/feedback-thread';
import { useUpdateFeedbackReviewStatus } from '@mastra/react/hooks/feedback';

import { useCreateFeedback, useDeleteFeedback, useSpanFeedback } from '@mastra/react/hooks/traces';
import { keepPreviousData } from '@tanstack/react-query';
import { useState } from 'react';

type SpanFeedbackTabProps = {
  traceId: string;
  feedbackOptions?: FeedbackOptions;
  spanId: string;
};

/**
 * Feedback for a single span. Owns its own pagination: mount it with a `key`
 * on the trace/span pair so a page index never leaks across spans.
 */
export function SpanFeedbackTab({ traceId, spanId, feedbackOptions }: SpanFeedbackTabProps) {
  const [page, setPage] = useState(0);
  const feedback = useSpanFeedback({
    traceId,
    spanId,
    page,
    // Holds the shown page, and the composer's draft with it, while the next page loads.
    queryOptions: { enabled: !!traceId && !!spanId, placeholderData: keepPreviousData },
  });
  const create = useCreateFeedback({
    traceId,
    spanId,
    contextMode: feedbackOptions?.contextMode,
    feedbackUserId: feedbackOptions?.feedbackUserId,
  });
  const remove = useDeleteFeedback({ traceId, spanId });
  const updateReviewStatus = useUpdateFeedbackReviewStatus();

  if (feedback.isLoading) return <FeedbackThreadSkeleton />;
  if (feedback.error) return <FeedbackThreadError />;
  if (!feedback.data) return null;

  return (
    <FeedbackThread
      feedbackData={feedback.data}
      onPageChange={setPage}
      onSubmit={text => create.mutateAsync({ text })}
      onDelete={feedbackOptions?.allowDelete === false ? undefined : feedbackId => remove.mutateAsync({ feedbackId })}
      onMarkReviewed={
        feedbackOptions?.allowReview === false
          ? undefined
          : feedbackId => updateReviewStatus.mutateAsync({ feedbackId, reviewStatus: 'reviewed' })
      }
    />
  );
}
