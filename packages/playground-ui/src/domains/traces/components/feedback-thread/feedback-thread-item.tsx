import type { FeedbackListItem } from '@mastra/react/hooks/feedback';
import { useState } from 'react';
import { FeedbackDeleteDialog } from './feedback-delete-dialog';
import { FeedbackItemActions } from './feedback-item-actions';
import { FeedbackItemStatus } from './feedback-item-status';
import { useFeedbackThread } from './feedback-thread-context';
import { formatFeedbackBody } from './format-feedback-body';
import { feedbackAuthorLabel } from '@/domains/traces/utils/feedback-author';
import { Avatar } from '@/ds/components/Avatar';
import {
  CommentItem,
  CommentItemAuthor,
  CommentItemAvatar,
  CommentItemBody,
  CommentItemContent,
  CommentItemHeader,
  CommentItemTimestamp,
} from '@/ds/components/Comment';
import { Notice } from '@/ds/components/Notice';
import { usePendingAction } from '@/hooks/use-pending-action';
import { formatDate } from '@/utils/date-format';

const REVIEW_FAILED_MESSAGE = 'Could not mark this feedback reviewed. Please try again.';

export type FeedbackThreadItemProps = {
  item: FeedbackListItem;
  onDelete?: (feedbackId: string) => Promise<unknown>;
  onMarkReviewed?: (feedbackId: string) => Promise<unknown>;
};

/** One feedback comment. Its review and deletion are its own: each waits for, and reports, its own request. */
export function FeedbackThreadItem({ item, onDelete, onMarkReviewed }: FeedbackThreadItemProps) {
  const { variant } = useFeedbackThread();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const review = usePendingAction(async (feedbackId: string) => {
    await onMarkReviewed?.(feedbackId);
  });

  const ts = new Date(item.timestamp);
  const author = feedbackAuthorLabel(item);
  const avatar = author && <Avatar name={author} src={item.author?.avatarUrl} size="sm" />;
  const name = author && <CommentItemAuthor>{author}</CommentItemAuthor>;
  const timestamp = (
    <CommentItemTimestamp dateTime={ts.toISOString()}>{formatDate(ts, 'date-time')}</CommentItemTimestamp>
  );
  const status = <FeedbackItemStatus item={item} />;
  const body = <CommentItemBody>{formatFeedbackBody(item)}</CommentItemBody>;
  const reviewFailed = review.failed && (
    <Notice variant="destructive" role="alert">
      <Notice.Message>{REVIEW_FAILED_MESSAGE}</Notice.Message>
    </Notice>
  );

  // A pending comment has no stored record yet, and a deleting one is on its way out: nothing to review or delete.
  const actionableId =
    item.feedbackId && !item.isPending && item.deleteStatus !== 'deleting' ? item.feedbackId : undefined;
  const markReviewed =
    actionableId && onMarkReviewed && item.reviewStatus !== 'reviewed'
      ? () => void review.run(actionableId)
      : undefined;
  const requestDelete = actionableId && onDelete ? () => setConfirmingDelete(true) : undefined;
  const actions = (markReviewed || requestDelete) && (
    <FeedbackItemActions
      onMarkReviewed={markReviewed}
      markReviewedDisabled={review.isRunning}
      onRequestDelete={requestDelete}
    />
  );
  const deleteDialog = confirmingDelete && actionableId && onDelete && (
    <FeedbackDeleteDialog onConfirm={() => onDelete(actionableId)} onClose={() => setConfirmingDelete(false)} />
  );

  // The thread variant lays the row out as avatar gutter + content column.
  // Without an author there is nothing to align under, so skip the gutter entirely.
  if (variant === 'thread') {
    return (
      <CommentItem>
        {avatar && <CommentItemAvatar>{avatar}</CommentItemAvatar>}
        <CommentItemContent>
          <CommentItemHeader>
            {name}
            {timestamp}
            {status}
            {actions}
          </CommentItemHeader>
          {body}
          {reviewFailed}
        </CommentItemContent>
        {deleteDialog}
      </CommentItem>
    );
  }

  // Stacked variants have no gutter, so the avatar sits inline in the header.
  return (
    <CommentItem>
      <CommentItemHeader>
        {avatar}
        {name}
        {timestamp}
        {status}
        {actions}
      </CommentItemHeader>
      {body}
      {reviewFailed}
      {deleteDialog}
    </CommentItem>
  );
}
