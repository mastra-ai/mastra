import type { DatasetExperiment } from '@mastra/client-js';
import { ExperimentsList } from '@mastra/playground-ui/domains/experiments';
import { useExperimentsListMetrics } from '@mastra/react/hooks/experiments';

export interface ExperimentUsageCellsProps {
  experiment: DatasetExperiment;
  /** Every listed experiment: the rows share one metrics request for all of them. */
  experiments: DatasetExperiment[];
}

/** The usage cells of an experiment row. They read the metrics of the listed experiments and pick their state. */
export function ExperimentUsageCells({ experiment, experiments }: ExperimentUsageCellsProps) {
  const { data, isPending, error } = useExperimentsListMetrics({ experiments, supportsMetrics: true });

  if (isPending) return <ExperimentsList.UsageSkeleton experiment={experiment} />;
  if (error && !data) return <ExperimentsList.UsageError experiment={experiment} />;
  if (!data) return null;
  return <ExperimentsList.Usage metrics={data.get(experiment.id)} />;
}
