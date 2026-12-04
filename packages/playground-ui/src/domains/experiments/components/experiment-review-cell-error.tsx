import type { DatasetExperiment } from '@mastra/client-js';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';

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
