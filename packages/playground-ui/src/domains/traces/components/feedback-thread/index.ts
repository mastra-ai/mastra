import { FeedbackThreadComposer } from './feedback-thread-composer';
import { FeedbackThreadItems } from './feedback-thread-items';
import { FeedbackThreadListError } from './feedback-thread-list-error';
import { FeedbackThreadListSkeleton } from './feedback-thread-list-skeleton';
import { FeedbackThreadPagination } from './feedback-thread-pagination';
import { FeedbackThreadRoot } from './feedback-thread-root';

/**
 * Feedback as a comment thread: the composer on top, the page of feedback below it. The host loads the
 * page where it renders the list and picks its state there, next to the composer, so the composer and
 * its draft stay mounted while a page loads or fails. Key it by what the feedback is about
 * (`key={traceId}`), so a draft never carries over to another trace or span.
 *
 * @example
 * <FeedbackThread key={traceId}>
 *   <FeedbackThread.Composer onSubmit={text => createFeedback({ text })} />
 *   <FeedbackList />
 * </FeedbackThread>
 *
 * function FeedbackList() {
 *   const [page, setPage] = useState(0);
 *   const { data, isLoading, error, refetch } = useFeedback({ page });
 *   if (isLoading) return <FeedbackThread.ListSkeleton />;
 *   if (error) return <FeedbackThread.ListError onRetry={refetch} />;
 *   if (!data) return null;
 *   return (
 *     <>
 *       <FeedbackThread.Items items={data.feedback} onDelete={deleteFeedback} onMarkReviewed={markReviewed} />
 *       <FeedbackThread.Pagination page={page} hasMore={data.pagination.hasMore} onPageChange={setPage} />
 *     </>
 *   );
 * }
 */
export const FeedbackThread = Object.assign(FeedbackThreadRoot, {
  Composer: FeedbackThreadComposer,
  Items: FeedbackThreadItems,
  Pagination: FeedbackThreadPagination,
  ListSkeleton: FeedbackThreadListSkeleton,
  ListError: FeedbackThreadListError,
});

export type { FeedbackThreadProps } from './feedback-thread-root';
export type { FeedbackThreadComposerProps } from './feedback-thread-composer';
export type { FeedbackThreadItemsProps } from './feedback-thread-items';
export type { FeedbackThreadPaginationProps } from './feedback-thread-pagination';
export type { FeedbackThreadListErrorProps } from './feedback-thread-list-error';
