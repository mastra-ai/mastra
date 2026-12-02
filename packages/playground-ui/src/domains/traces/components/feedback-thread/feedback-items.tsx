import type { FeedbackItem } from '@mastra/client-js';
import type { FeedbackListItem } from '@mastra/react/hooks/feedback';
import { ReviewStatusBadge } from '@/domains/review/components/review-status-badge';
import { feedbackAuthorLabel } from '@/domains/traces/utils/feedback-author';
import { Avatar } from '@/ds/components/Avatar';
import { Button } from '@/ds/components/Button';
import {
  CommentItem,
  CommentItemActions,
  CommentItemAuthor,
  CommentItemAvatar,
  CommentItemBody,
  CommentItemContent,
  CommentItemHeader,
  CommentItemTimestamp,
  CommentList,
} from '@/ds/components/Comment';
import type { CommentVariant } from '@/ds/components/Comment';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Txt } from '@/ds/components/Txt';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { Icon } from '@/ds/icons/Icon';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { formatDate } from '@/utils/date-format';

// The server defaults `reviewStatus` to `needs-review`, so a missing value means the same.
function FeedbackReviewStatusBadge({ status }: { status: FeedbackItem['reviewStatus'] }) {
  const resolved = status === 'reviewed' ? 'reviewed' : 'needs-review';
  return (
    <ReviewStatusBadge data-slot="feedback-review-status" status={resolved}>
      {resolved === 'reviewed' ? 'Reviewed' : 'Needs review'}
    </ReviewStatusBadge>
  );
}

function FeedbackItemStatus({ item }: { item: FeedbackListItem }) {
  if (item.isPending) {
    return (
      <Txt as="span" variant="meta" tone="muted" data-slot="feedback-pending">
        Sending…
      </Txt>
    );
  }
  if (item.deleteStatus === 'deleting') {
    return (
      <Txt as="span" variant="meta" tone="muted" data-slot="feedback-deleting">
        Deleting…
      </Txt>
    );
  }
  return <FeedbackReviewStatusBadge status={item.reviewStatus} />;
}

function formatBody(fb: FeedbackItem): string {
  const text = fb.comment || (typeof fb.value === 'string' ? fb.value : '');
  if (text) return text;
  if (fb.feedbackType === 'thumbs') return fb.value === 1 ? '\u{1F44D}' : '\u{1F44E}';
  return String(fb.value ?? '');
}

type FeedbackItemsProps = {
  variant: CommentVariant;
  items: FeedbackListItem[];
  onRequestDelete?: (feedbackId: string) => void;
  /** A deletion is in flight, so no other one can start. */
  deleteDisabled: boolean;
  onMarkReviewed?: (feedbackId: string) => void;
  /** feedbackId whose review-status update is in flight (disables its action). */
  pendingFeedbackId?: string;
};

export function FeedbackItems({
  variant,
  items,
  onRequestDelete,
  deleteDisabled,
  onMarkReviewed,
  pendingFeedbackId,
}: FeedbackItemsProps) {
  const rows = items.map((fb, index) => {
    const ts = new Date(fb.timestamp);
    const author = feedbackAuthorLabel(fb);
    const avatar = author ? <Avatar name={author} src={fb.author?.avatarUrl} size="sm" /> : null;
    const name = author && <CommentItemAuthor>{author}</CommentItemAuthor>;
    const timestamp = (
      <CommentItemTimestamp dateTime={ts.toISOString()}>{formatDate(ts, 'date-time')}</CommentItemTimestamp>
    );
    const feedbackId = fb.feedbackId;
    // A pending comment has no stored record yet, and a deleting one is on its way out,
    // so there is nothing to review or delete.
    const status = <FeedbackItemStatus item={fb} />;
    const hasActions = Boolean(feedbackId && !fb.isPending && fb.deleteStatus !== 'deleting');
    const canMarkReviewed = Boolean(hasActions && onMarkReviewed && fb.reviewStatus !== 'reviewed');
    const canDelete = Boolean(hasActions && onRequestDelete);
    const actions = feedbackId && (canMarkReviewed || canDelete) && (
      <CommentItemActions>
        <DropdownMenu>
          <DropdownMenu.Trigger
            render={
              <Button size="icon-sm" variant="ghost" aria-label="Feedback actions">
                <IconDotGrid1x3Horizontal />
              </Button>
            }
          />
          <DropdownMenu.Content align="end">
            {canMarkReviewed && (
              <DropdownMenu.Item
                disabled={pendingFeedbackId === feedbackId}
                onSelect={() => onMarkReviewed?.(feedbackId)}
              >
                <Icon size="xs">
                  <IconClipboard2 />
                </Icon>
                Mark reviewed
              </DropdownMenu.Item>
            )}
            {canDelete && (
              <DropdownMenu.Item disabled={deleteDisabled} onSelect={() => onRequestDelete?.(feedbackId)}>
                <Icon size="xs">
                  <TrashIcon />
                </Icon>
                Delete feedback
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu>
      </CommentItemActions>
    );
    const body = <CommentItemBody>{formatBody(fb)}</CommentItemBody>;
    const key = feedbackId ?? `${fb.traceId}-${index}`;

    // The thread variant lays the row out as avatar gutter + content column.
    // Without an author there is nothing to align under, so skip the gutter entirely.
    if (variant === 'thread') {
      return (
        <CommentItem key={key}>
          {avatar && <CommentItemAvatar>{avatar}</CommentItemAvatar>}
          <CommentItemContent>
            <CommentItemHeader>
              {name}
              {timestamp}
              {status}
              {actions}
            </CommentItemHeader>
            {body}
          </CommentItemContent>
        </CommentItem>
      );
    }

    // Stacked variants have no gutter, so the avatar sits inline in the header.
    return (
      <CommentItem key={key}>
        <CommentItemHeader>
          {avatar}
          {name}
          {timestamp}
          {status}
          {actions}
        </CommentItemHeader>
        {body}
      </CommentItem>
    );
  });

  // Thread rows are stream entries rendered as `div`s, not list items.
  return variant === 'thread' ? <>{rows}</> : <CommentList>{rows}</CommentList>;
}
