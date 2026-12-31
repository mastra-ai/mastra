import type { DatasetExperiment, DatasetRecord } from '@mastra/client-js';
import { useDatasetsByIds } from '@mastra/react/hooks/datasets';

/**
 * Dataset names by id for the listed experiments: the first page of datasets the host already has, plus the
 * datasets of loaded experiments that are not on it. Until those resolve, their rows show the dataset's short id.
 */
export function useExperimentDatasetNames(
  datasets: DatasetRecord[],
  experiments: DatasetExperiment[],
): ReadonlyMap<string, string> {
  const datasetIds = experiments.flatMap(experiment => (experiment.datasetId ? [experiment.datasetId] : []));
  const { data: experimentDatasets = [] } = useDatasetsByIds({ datasetIds });
  return new Map([...datasets, ...experimentDatasets].map(dataset => [dataset.id, dataset.name]));
}
