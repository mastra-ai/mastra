import { ExperimentReviewBadge } from './experiment-review-badge';
import { DataList } from '@/ds/components/DataList';

export interface ExperimentReviewSummary {
  needsReview: number;
  complete: number;
  total: number;
}

/** The Review cell of an experiment row: how many of its results wait for review, or how many were reviewed. */
export function ExperimentReviewCell({ review }: { review?: ExperimentReviewSummary }) {
  return (
    <DataList.Cell className="text-center">
      <ExperimentReviewBadge review={review} />
    </DataList.Cell>
  );
}
