import type { DatasetExperiment } from '@mastra/client-js';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { ExperimentReviewBadge } from './experiment-review-badge';
import { DataList } from '@/ds/components/DataList';
import { SkeletonText } from '@/ds/components/Skeleton';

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

/** The Review cell while the host loads the review summary. */
export function ExperimentReviewCellSkeleton({ experiment }: { experiment: DatasetExperiment }) {
  return (
    <DataList.Cell role="status" aria-label={`Loading review for ${getExperimentDisplayName(experiment)}`}>
      <SkeletonText className="mx-auto w-16" />
    </DataList.Cell>
  );
}
