import type { FeedbackListItem } from '@mastra/react/hooks/feedback';
import { FeedbackReviewStatusBadge } from './feedback-review-status-badge';
import { Txt } from '@/ds/components/Txt';

/** "Sending…" while a comment is not stored yet, "Deleting…" while it is on its way out, else its review status. */
export function FeedbackItemStatus({ item }: { item: FeedbackListItem }) {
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
