import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import { FeedbackThread } from '@mastra/playground-ui/domains/traces/components/feedback-thread';
import { useUpdateFeedbackReviewStatus } from '@mastra/react/hooks/feedback';
import { useDeleteFeedback, useSpanFeedback } from '@mastra/react/hooks/traces';
import { keepPreviousData } from '@tanstack/react-query';
import { useState } from 'react';

type SpanFeedbackListProps = {
  traceId: string;
  spanId: string;
  feedbackOptions?: FeedbackOptions;
};

/** The span's page of feedback under the composer. It loads the page, so it picks what shows. */
export function SpanFeedbackList({ traceId, spanId, feedbackOptions }: SpanFeedbackListProps) {
  const [page, setPage] = useState(0);
  const feedback = useSpanFeedback({
    traceId,
    spanId,
    page,
    // Holds the shown page while the next one loads.
    queryOptions: { enabled: !!traceId && !!spanId, placeholderData: keepPreviousData },
  });
  const remove = useDeleteFeedback({ traceId, spanId });
  const updateReviewStatus = useUpdateFeedbackReviewStatus();

  if (feedback.isLoading) return <FeedbackThread.ListSkeleton />;
  if (feedback.error) return <FeedbackThread.ListError onRetry={() => void feedback.refetch()} />;
  if (!feedback.data) return null;

  return (
    <FeedbackThread.List
      feedbackData={feedback.data}
      onPageChange={setPage}
      onDelete={feedbackOptions?.allowDelete === false ? undefined : feedbackId => remove.mutateAsync({ feedbackId })}
      onMarkReviewed={
        feedbackOptions?.allowReview === false
          ? undefined
          : feedbackId => updateReviewStatus.mutateAsync({ feedbackId, reviewStatus: 'reviewed' })
      }
    />
  );
}
