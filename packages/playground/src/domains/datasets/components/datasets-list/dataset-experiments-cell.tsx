import type { DatasetRecord } from '@mastra/client-js';
import { DatasetsList } from '@mastra/playground-ui/domains/datasets';
import { useExperiments } from '@mastra/react/hooks/datasets';

/** The Experiments cell of a dataset row. It reads the experiments (one shared request) and picks its state. */
export function DatasetExperimentsCell({ dataset }: { dataset: DatasetRecord }) {
  const { data, isPending, error } = useExperiments();

  if (isPending) return <DatasetsList.ExperimentsSummarySkeleton dataset={dataset} />;
  if (error && !data) return <DatasetsList.ExperimentsSummaryError dataset={dataset} />;
  if (!data) return null;
  return <DatasetsList.ExperimentsSummary dataset={dataset} experiments={data.experiments} />;
}
