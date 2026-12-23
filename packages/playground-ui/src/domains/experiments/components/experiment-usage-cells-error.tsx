import type { DatasetExperiment } from '@mastra/client-js';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { ExperimentUsageStateCells } from './experiment-usage-state-cells';

/** The usage cells when the host failed to load the experiments' metrics. */
export function ExperimentUsageCellsError({ experiment }: { experiment: DatasetExperiment }) {
  return (
    <ExperimentUsageStateCells
      label={`Usage unavailable for ${getExperimentDisplayName(experiment)}`}
      text="Unavailable"
    />
  );
}
