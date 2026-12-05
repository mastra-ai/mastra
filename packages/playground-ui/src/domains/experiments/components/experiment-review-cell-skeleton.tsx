import type { DatasetExperiment } from '@mastra/client-js';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';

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
