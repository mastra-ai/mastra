import type { FeedbackListItem } from '@mastra/react/hooks/feedback';
import { useFeedbackThread } from './feedback-thread-context';
import { FeedbackThreadItem } from './feedback-thread-item';
import { CommentList } from '@/ds/components/Comment';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';

const DELETE_FAILED_MESSAGE = 'Could not delete feedback. Please try again.';

export type FeedbackThreadItemsProps = {
  /**
   * The page's feedback. Rows flagged `isPending` are not stored yet: they show "Sending…" and get no
   * actions. Rows with `deleteStatus: 'deleting'` show "Deleting…" and get no actions; `failed` rows are
   * shown again with an error.
   */
  items: FeedbackListItem[];
  /** When provided, records with a feedbackId get a delete action, confirmed first. A rejection keeps the confirmation open. */
  onDelete?: (feedbackId: string) => Promise<unknown>;
  /** When provided, unreviewed rows get a "Mark reviewed" action, disabled while that row's update is in flight. */
  onMarkReviewed?: (feedbackId: string) => Promise<unknown>;
};

/** The page of feedback under the composer, each row with its actions. */
export function FeedbackThreadItems({ items, onDelete, onMarkReviewed }: FeedbackThreadItemsProps) {
  const { variant } = useFeedbackThread();
  if (items.length === 0) {
    return (
      <Txt variant="body" tone="muted" className="text-center">
        No feedback yet
      </Txt>
    );
  }

  const queuedDeleteFailed = items.some(item => item.deleteStatus === 'failed');
  const rows = items.map((item, index) => (
    <FeedbackThreadItem
      key={item.feedbackId ?? `${item.traceId}-${index}`}
      item={item}
      onDelete={onDelete}
      onMarkReviewed={onMarkReviewed}
    />
  ));

  return (
    <>
      {queuedDeleteFailed && (
        <Notice variant="destructive" role="alert">
          <Notice.Message>{DELETE_FAILED_MESSAGE}</Notice.Message>
        </Notice>
      )}
      {/* Thread rows are stream entries rendered as `div`s, not list items. */}
      <div className="min-h-0 overflow-y-auto">{variant === 'thread' ? rows : <CommentList>{rows}</CommentList>}</div>
    </>
  );
}
