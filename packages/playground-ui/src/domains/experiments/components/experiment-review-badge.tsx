import type { ExperimentReviewSummary } from './experiment-review-cell';
import { Badge } from '@/ds/components/Badge';

export function ExperimentReviewBadge({ review }: { review?: ExperimentReviewSummary }) {
  const inPipeline = review ? review.needsReview + review.complete : 0;
  if (!review || inPipeline === 0) return <span className="text-subtle-foreground">—</span>;
  if (review.needsReview > 0) {
    return (
      <Badge size="xs" variant="warning">
        {review.needsReview} pending
      </Badge>
    );
  }
  return (
    <Badge size="xs" variant="success">
      {review.complete}/{inPipeline} reviewed
    </Badge>
  );
}
