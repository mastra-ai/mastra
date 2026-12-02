import type { FeedbackListResponse } from '@mastra/react/hooks/feedback';
import { useState } from 'react';
import { FeedbackItems } from './feedback-items';
import { useFeedbackThread } from './feedback-thread-context';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { IconChevronLeftMedium } from '@/ds/icons/central/IconChevronLeftMedium';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import { TrashIcon } from '@/ds/icons/TrashIcon';

const DELETE_FAILED_MESSAGE = 'Could not delete feedback. Please try again.';

export type FeedbackThreadListProps = {
  /**
   * The page of feedback to show. Rows flagged `isPending` are not stored yet: they show "Sending…" and
   * get no actions. Rows with `deleteStatus: 'deleting'` show "Deleting…" and get no actions; `failed`
   * rows are shown again with an error.
   */
  feedbackData: FeedbackListResponse;
  onPageChange?: (page: number) => void;
  /** When provided, records with a feedbackId get a delete action, confirmed first. A rejection keeps the confirmation open. */
  onDelete?: (feedbackId: string) => Promise<unknown>;
  /** When provided, unreviewed rows get a "Mark reviewed" action, disabled while its update is in flight. */
  onMarkReviewed?: (feedbackId: string) => Promise<unknown>;
};

/** The page of feedback under the composer, with its paging and per-row actions. */
export function FeedbackThreadList({ feedbackData, onPageChange, onDelete, onMarkReviewed }: FeedbackThreadListProps) {
  const { variant } = useFeedbackThread();
  const [feedbackIdToDelete, setFeedbackIdToDelete] = useState<string>();
  const [isDeleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [reviewingFeedbackId, setReviewingFeedbackId] = useState<string>();

  const feedbackItems = feedbackData.feedback;
  const currentPage = feedbackData.pagination?.page ?? 0;
  const hasMore = feedbackData.pagination?.hasMore ?? false;
  const queuedDeleteFailed = feedbackItems.some(item => item.deleteStatus === 'failed');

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
    <>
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
    </>
  );
}
