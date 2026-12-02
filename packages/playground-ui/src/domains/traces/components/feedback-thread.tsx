import type { FeedbackItem } from '@mastra/client-js';
import type { FeedbackListItem, FeedbackListResponse } from '@mastra/react/hooks/feedback';
import { useState } from 'react';
import { ReviewStatusBadge } from '@/domains/review/components/review-status-badge';
import { feedbackAuthorLabel } from '@/domains/traces/utils/feedback-author';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Avatar } from '@/ds/components/Avatar';
import { Button } from '@/ds/components/Button';
import {
  Comment,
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
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/ds/components/InputGroup';
import { Notice } from '@/ds/components/Notice';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { IconArrowUp } from '@/ds/icons/central/IconArrowUp';
import { IconChevronLeftMedium } from '@/ds/icons/central/IconChevronLeftMedium';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { Icon } from '@/ds/icons/Icon';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { formatDate } from '@/utils/date-format';

const SUBMIT_FAILED_MESSAGE = 'Could not save feedback. Please try again.';
const DELETE_FAILED_MESSAGE = 'Could not delete feedback. Please try again.';

export type FeedbackThreadProps = {
  /**
   * The page of feedback to show. Rows flagged `isPending` are not stored yet: they show "Sending…" and
   * get no actions. Rows with `deleteStatus: 'deleting'` show "Deleting…" and get no actions; `failed`
   * rows are shown again with an error.
   */
  feedbackData: FeedbackListResponse;
  onPageChange?: (page: number) => void;
  /** Saves a comment. The composer stays busy until it settles; a rejection keeps the draft and says so. */
  onSubmit: (text: string) => Promise<unknown>;
  /** When provided, records with a feedbackId get a delete action, confirmed first. A rejection keeps the confirmation open. */
  onDelete?: (feedbackId: string) => Promise<unknown>;
  /** When provided, unreviewed rows get a "Mark reviewed" action, disabled while its update is in flight. */
  onMarkReviewed?: (feedbackId: string) => Promise<unknown>;
  /**
   * Comment layout variant. Defaults to `thread` (avatar gutter + content column);
   * `embed` renders a compact card suitable for inline use.
   */
  variant?: CommentVariant;
};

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

function FeedbackItems({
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

/**
 * Feedback rendered as a comment thread: a composer above, existing records below. It draws the page of
 * feedback it is given and reports every action through a callback; the host loads the feedback and
 * renders `FeedbackThreadSkeleton` until it arrives.
 */
export function FeedbackThread({
  feedbackData,
  onPageChange,
  onSubmit,
  onDelete,
  onMarkReviewed,
  variant = 'thread',
}: FeedbackThreadProps) {
  const [text, setText] = useState('');
  const [isSubmitting, setSubmitting] = useState(false);
  const [submitFailed, setSubmitFailed] = useState(false);
  const [feedbackIdToDelete, setFeedbackIdToDelete] = useState<string>();
  const [isDeleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [reviewingFeedbackId, setReviewingFeedbackId] = useState<string>();
  const sendBlocked = text.trim().length === 0 || isSubmitting;

  const feedbackItems = feedbackData.feedback;
  const currentPage = feedbackData.pagination?.page ?? 0;
  const hasMore = feedbackData.pagination?.hasMore ?? false;
  const queuedDeleteFailed = feedbackItems.some(item => item.deleteStatus === 'failed');

  const submit = async (draft: string) => {
    setSubmitFailed(false);
    setSubmitting(true);
    try {
      await onSubmit(draft);
      // Text typed while the comment was sending is a new draft: keep it.
      setText(current => (current === draft ? '' : current));
    } catch {
      // Keep the draft so the comment isn't lost.
      setSubmitFailed(true);
    } finally {
      setSubmitting(false);
    }
  };

  const confirmDelete = async (feedbackId: string, deleteFeedback: (feedbackId: string) => Promise<unknown>) => {
    setDeleteFailed(false);
    setDeleting(true);
    try {
      await deleteFeedback(feedbackId);
      setFeedbackIdToDelete(undefined);
    } catch {
      // Keep the confirmation open so the deletion can be retried.
      setDeleteFailed(true);
    } finally {
      setDeleting(false);
    }
  };

  const requestDelete = (feedbackId: string) => {
    setDeleteFailed(false);
    setFeedbackIdToDelete(feedbackId);
  };

  const markReviewed = async (feedbackId: string, markFeedbackReviewed: (feedbackId: string) => Promise<unknown>) => {
    setReviewingFeedbackId(feedbackId);
    try {
      await markFeedbackReviewed(feedbackId);
    } catch {
      // The row keeps its "Needs review" badge, so the action can be tried again.
    } finally {
      setReviewingFeedbackId(undefined);
    }
  };

  return (
    <Comment variant={variant} className="min-h-0 gap-3">
      <FeedbackComposer
        value={text}
        onChange={setText}
        sendBlocked={sendBlocked}
        onSubmit={() => {
          if (!sendBlocked) void submit(text.trim());
        }}
      />
      {submitFailed && (
        <Notice variant="destructive" role="alert">
          <Notice.Message>{SUBMIT_FAILED_MESSAGE}</Notice.Message>
        </Notice>
      )}
      {queuedDeleteFailed && (
        <Notice variant="destructive" role="alert">
          <Notice.Message>{DELETE_FAILED_MESSAGE}</Notice.Message>
        </Notice>
      )}

      <div className="min-h-0 overflow-y-auto">
        {feedbackItems.length === 0 ? (
          <Txt variant="body" tone="muted" className="text-center">
            No feedback yet
          </Txt>
        ) : (
          <FeedbackItems
            variant={variant}
            items={feedbackItems}
            onRequestDelete={onDelete ? requestDelete : undefined}
            deleteDisabled={isDeleting}
            onMarkReviewed={onMarkReviewed && (feedbackId => void markReviewed(feedbackId, onMarkReviewed))}
            pendingFeedbackId={reviewingFeedbackId}
          />
        )}
      </div>

      {(hasMore || currentPage > 0) && (
        <div className="flex items-center gap-2">
          <Button
            icon={<IconChevronLeftMedium />}
            size="sm"
            variant="ghost"
            disabled={currentPage === 0}
            onClick={() => onPageChange?.(currentPage - 1)}
          >
            Previous
          </Button>
          <Button
            icon={<IconChevronRightMedium />}
            size="sm"
            variant="ghost"
            disabled={!hasMore}
            onClick={() => onPageChange?.(currentPage + 1)}
          >
            Next
          </Button>
        </div>
      )}

      <AlertDialog
        open={feedbackIdToDelete !== undefined}
        onOpenChange={open => {
          if (!open && !isDeleting) setFeedbackIdToDelete(undefined);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>Delete feedback?</AlertDialog.Title>
            <AlertDialog.Description>
              This permanently deletes this feedback comment. This action cannot be undone.
            </AlertDialog.Description>
          </AlertDialog.Header>
          {deleteFailed && (
            <Notice variant="destructive" role="alert">
              <Notice.Message>{DELETE_FAILED_MESSAGE}</Notice.Message>
            </Notice>
          )}
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={isDeleting}>Cancel</AlertDialog.Cancel>
            <Button
              icon={<TrashIcon />}
              variant="primary"
              onClick={() => {
                if (feedbackIdToDelete && onDelete) void confirmDelete(feedbackIdToDelete, onDelete);
              }}
              loading={isDeleting}
            >
              Delete
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>
    </Comment>
  );
}

type FeedbackComposerProps = {
  value: string;
  onChange: (value: string) => void;
  sendBlocked: boolean;
  onSubmit: () => void;
  disabled?: boolean;
};

/** The "Leave feedback" field. Same size/variant as the timeline search field so switching tabs doesn't shift the layout. */
function FeedbackComposer({ value, onChange, sendBlocked, onSubmit, disabled = false }: FeedbackComposerProps) {
  return (
    <form
      aria-label="Leave feedback"
      className="flex w-full items-center gap-2"
      onSubmit={event => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <InputGroup size="sm">
        <InputGroupInput
          aria-label="Leave feedback"
          placeholder="Leave feedback"
          value={value}
          disabled={disabled}
          onChange={event => onChange(event.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton type="submit" aria-label="Send feedback" disabled={sendBlocked || disabled}>
            <IconArrowUp />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}

export type FeedbackThreadSkeletonProps = {
  /** The variant of the thread it stands in for. */
  variant?: CommentVariant;
};

/** The thread while its feedback loads: the composer in place (inert) above placeholder comments. */
export function FeedbackThreadSkeleton({ variant = 'thread' }: FeedbackThreadSkeletonProps) {
  return (
    <Comment variant={variant} className="min-h-0 gap-3">
      <FeedbackComposer value="" onChange={() => {}} sendBlocked onSubmit={() => {}} disabled />
      <div role="status" aria-label="Loading feedback" className="flex flex-col gap-4">
        {['70%', '45%'].map(width => (
          <div key={width} className="flex flex-col gap-2">
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-3.5" style={{ width }} />
          </div>
        ))}
      </div>
    </Comment>
  );
}

/** The thread when its feedback failed to load. */
export function FeedbackThreadError() {
  return (
    <Notice variant="destructive" role="alert">
      <Notice.Message>Could not load feedback.</Notice.Message>
    </Notice>
  );
}
