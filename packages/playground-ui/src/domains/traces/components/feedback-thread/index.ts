import { FeedbackThreadList } from './feedback-thread-list';
import { FeedbackThreadListError } from './feedback-thread-list-error';
import { FeedbackThreadListSkeleton } from './feedback-thread-list-skeleton';
import { FeedbackThreadRoot } from './feedback-thread-root';

/**
 * Feedback as a comment thread: the composer on top, the page of feedback below it. The host loads the
 * page where it renders the list slot and picks its state there, so the composer and its draft stay
 * mounted while a page loads or fails. Key it by what the feedback is about (`key={traceId}`), so a draft
 * never carries over to another trace or span.
 *
 * @example
 * <FeedbackThread key={traceId} onSubmit={text => createFeedback({ text })}>
 *   <FeedbackList />
 * </FeedbackThread>
 *
 * function FeedbackList() {
 *   const [page, setPage] = useState(0);
 *   const { data, isLoading, error, refetch } = useFeedback({ page });
 *   if (isLoading) return <FeedbackThread.ListSkeleton />;
 *   if (error) return <FeedbackThread.ListError onRetry={refetch} />;
 *   if (!data) return null;
 *   return <FeedbackThread.List feedbackData={data} onPageChange={setPage} onDelete={deleteFeedback} />;
 * }
 */
export const FeedbackThread = Object.assign(FeedbackThreadRoot, {
  List: FeedbackThreadList,
  ListSkeleton: FeedbackThreadListSkeleton,
  ListError: FeedbackThreadListError,
});

export type { FeedbackThreadProps } from './feedback-thread-root';
export type { FeedbackThreadListProps } from './feedback-thread-list';
export type { FeedbackThreadListErrorProps } from './feedback-thread-list-error';
