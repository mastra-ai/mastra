import type { DatasetExperiment } from '@mastra/client-js';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { ExperimentUsageStateCells } from './experiment-usage-state-cells';

/** The usage cells while the host loads the experiments' metrics. */
export function ExperimentUsageCellsSkeleton({ experiment }: { experiment: DatasetExperiment }) {
  return <ExperimentUsageStateCells label={`Loading usage for ${getExperimentDisplayName(experiment)}`} text="…" />;
}
