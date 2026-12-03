import type { DatasetRecord } from '@mastra/client-js';
import { DatasetsList } from '@mastra/playground-ui/domains/datasets';
import { useAllExperiments } from '@mastra/react/hooks/datasets';

/**
 * The Experiments cell of a dataset row. It reads every experiment (one shared query) and picks its state. The
 * summary waits for every page: on a part of them, it would miss the experiments of the later pages.
 */
export function DatasetExperimentsCell({ dataset }: { dataset: DatasetRecord }) {
  const { data, isPending, error, hasNextPage } = useAllExperiments();
  const complete = data !== undefined && !hasNextPage;

  if (isPending) return <DatasetsList.ExperimentsSummarySkeleton dataset={dataset} />;
  if (error && !complete) return <DatasetsList.ExperimentsSummaryError dataset={dataset} />;
  if (!data) return null;
  if (!complete) return <DatasetsList.ExperimentsSummarySkeleton dataset={dataset} />;
  return <DatasetsList.ExperimentsSummary dataset={dataset} experiments={data} />;
}
