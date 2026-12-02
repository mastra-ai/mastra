import type { ReactNode } from 'react';
import { FeedbackThreadContext } from './feedback-thread-context';
import { Comment } from '@/ds/components/Comment';
import type { CommentVariant } from '@/ds/components/Comment';

export type FeedbackThreadProps = {
  /**
   * Comment layout variant. Defaults to `thread` (avatar gutter + content column);
   * `embed` renders a compact card suitable for inline use.
   */
  variant?: CommentVariant;
  /**
   * `FeedbackThread.Composer`, then the feedback the host picks where it loads it:
   * `FeedbackThread.ListSkeleton` while the page loads, `FeedbackThread.ListError` when it failed, then
   * `FeedbackThread.Items` and `FeedbackThread.Pagination`.
   */
  children: ReactNode;
};

/** Feedback as a comment thread: lays out its parts in the thread's comment variant. */
export function FeedbackThreadRoot({ variant = 'thread', children }: FeedbackThreadProps) {
  return (
    <FeedbackThreadContext.Provider value={{ variant }}>
      <Comment variant={variant} className="min-h-0 gap-3">
        {children}
      </Comment>
    </FeedbackThreadContext.Provider>
  );
}
