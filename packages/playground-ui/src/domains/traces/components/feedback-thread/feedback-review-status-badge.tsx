import type { FeedbackItem } from '@mastra/client-js';
import { ReviewStatusBadge } from '@/domains/review/components/review-status-badge';

/** Whether the feedback was reviewed. The server defaults `reviewStatus` to `needs-review`, so a missing value means the same. */
export function FeedbackReviewStatusBadge({ status }: { status: FeedbackItem['reviewStatus'] }) {
  const resolved = status === 'reviewed' ? 'reviewed' : 'needs-review';
  return (
    <ReviewStatusBadge data-slot="feedback-review-status" status={resolved}>
      {resolved === 'reviewed' ? 'Reviewed' : 'Needs review'}
    </ReviewStatusBadge>
  );
}
