import type { DatasetExperiment } from '@mastra/client-js';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { Badge } from '@/ds/components/Badge';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';

export interface ExperimentReviewSummary {
  needsReview: number;
  complete: number;
  total: number;
}

function ReviewBadge({ review }: { review?: ExperimentReviewSummary }) {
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

/** The Review cell of an experiment row: how many of its results wait for review, or how many were reviewed. */
export function ExperimentReviewCell({ review }: { review?: ExperimentReviewSummary }) {
  return (
    <DataList.Cell className="text-center">
      <ReviewBadge review={review} />
    </DataList.Cell>
  );
}

/** The Review cell while the host loads the review summary. */
export function ExperimentReviewCellSkeleton({ experiment }: { experiment: DatasetExperiment }) {
  return (
    <DataList.Cell className="text-center">
      <Txt
        as="span"
        variant="caption"
        tone="muted"
        aria-label={`Loading review for ${getExperimentDisplayName(experiment)}`}
      >
        …
      </Txt>
    </DataList.Cell>
  );
}

/** The Review cell when the host failed to load the review summary. */
export function ExperimentReviewCellError({ experiment }: { experiment: DatasetExperiment }) {
  return (
    <DataList.Cell className="text-center">
      <Txt
        as="span"
        variant="caption"
        tone="muted"
        aria-label={`Review unavailable for ${getExperimentDisplayName(experiment)}`}
      >
        Unavailable
      </Txt>
    </DataList.Cell>
  );
}
