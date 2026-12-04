import { PaginatedList, TablePagination } from '@mastra/playground-ui/components/Table';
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

/**
 * The span's page of feedback under the composer. It loads the page, so it picks what shows: when a page
 * fails, the page shown before it stays, with a retry above it.
 */
export function SpanFeedbackList({ traceId, spanId, feedbackOptions }: SpanFeedbackListProps) {
  const [paging, setPaging] = useState({ page: 0, shownBefore: 0 });
  const feedback = useSpanFeedback({
    traceId,
    spanId,
    page: paging.page,
    // Holds the shown page while the next one loads.
    queryOptions: { enabled: !!traceId && !!spanId, placeholderData: keepPreviousData },
  });
  // The page shown before, read from the cache without asking for it again.
  const before = useSpanFeedback({ traceId, spanId, page: paging.shownBefore, queryOptions: { enabled: false } });
  const remove = useDeleteFeedback({ traceId, spanId });
  const updateReviewStatus = useUpdateFeedbackReviewStatus();

  if (feedback.isLoading) return <FeedbackThread.ListSkeleton />;
  const retry = () => void feedback.refetch();
  const shown = feedback.data ?? before.data;
  if (!shown) return <FeedbackThread.ListError onRetry={retry} />;

  const shownPage = shown.pagination?.page ?? 0;
  return (
    <>
      {feedback.isError && <FeedbackThread.ListError onRetry={retry} />}
      <PaginatedList>
        <FeedbackThread.Items
          items={shown.feedback}
          onDelete={
            feedbackOptions?.allowDelete === false ? undefined : feedbackId => remove.mutateAsync({ feedbackId })
          }
          onMarkReviewed={
            feedbackOptions?.allowReview === false
              ? undefined
              : feedbackId => updateReviewStatus.mutateAsync({ feedbackId, reviewStatus: 'reviewed' })
          }
        />
        {(shownPage > 0 || shown.pagination?.hasMore) && (
          <TablePagination
            aria-label="Feedback pages"
            page={shownPage}
            hasMore={shown.pagination?.hasMore ?? false}
            onPageChange={page => setPaging({ page, shownBefore: shownPage })}
          />
        )}
      </PaginatedList>
    </>
  );
}
