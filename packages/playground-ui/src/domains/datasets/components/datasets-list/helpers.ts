import type { DatasetExperiment, DatasetRecord } from '@mastra/client-js';
import { scoreSearch } from '@/lib/search/search-score';

export const DATASETS_LIST_COLUMNS =
  'minmax(12rem,2fr) minmax(6rem,1fr) minmax(5rem,1fr) minmax(10rem,1fr) minmax(7rem,1fr)';

export const DATASET_EXPERIMENT_OPTIONS = [
  { value: 'all', label: 'All datasets' },
  { value: 'with', label: 'With experiments' },
  { value: 'without', label: 'Without experiments' },
] as const;

/** What the datasets list reads of an experiment: which dataset it ran on and how it ended. */
export type DatasetExperimentRef = Pick<DatasetExperiment, 'datasetId' | 'status'>;

/** Distinct tags across all datasets, sorted alphabetically. */
export function getAllDatasetTags(datasets: DatasetRecord[]): string[] {
  const tagSet = new Set<string>();

  for (const dataset of datasets) {
    if (!Array.isArray(dataset.tags)) continue;

    for (const tag of dataset.tags) {
      tagSet.add(tag);
    }
  }

  return Array.from(tagSet).sort();
}

export function getDatasetTagOptions(datasets: DatasetRecord[]) {
  return [{ value: 'all', label: 'All tags' }, ...getAllDatasetTags(datasets).map(tag => ({ value: tag, label: tag }))];
}

/** The datasets whose name matches `search` and that carry `tagFilter` (`'all'`: any tag). */
export function filterDatasets(
  datasets: DatasetRecord[],
  { search, tagFilter }: { search: string; tagFilter: string },
): DatasetRecord[] {
  return datasets.filter(dataset => {
    const matchesSearch = scoreSearch(dataset.name, search) > 0;
    const matchesTag = tagFilter === 'all' || (Array.isArray(dataset.tags) && dataset.tags.includes(tagFilter));
    return matchesSearch && matchesTag;
  });
}

/** The datasets `with` or `without` experiments (`'all'`: every dataset), counted from `experiments`. */
export function filterByExperiments(
  datasets: DatasetRecord[],
  experimentFilter: string,
  experiments: DatasetExperimentRef[],
): DatasetRecord[] {
  if (experimentFilter === 'all') return datasets;
  const withExperiments = new Set(experiments.map(experiment => experiment.datasetId));
  return datasets.filter(dataset =>
    experimentFilter === 'with' ? withExperiments.has(dataset.id) : !withExperiments.has(dataset.id),
  );
}

export interface DatasetExperimentsSummary {
  count: number;
  /** Rounded share of completed experiments; undefined without experiments. */
  successPct?: number;
}

/** How many experiments ran on the dataset and which share of them completed. */
export function summarizeExperiments(
  datasetId: string,
  experiments: DatasetExperimentRef[],
): DatasetExperimentsSummary {
  const ofDataset = experiments.filter(experiment => experiment.datasetId === datasetId);
  if (ofDataset.length === 0) return { count: 0 };
  const completed = ofDataset.filter(experiment => experiment.status === 'completed').length;
  return { count: ofDataset.length, successPct: Math.round((completed / ofDataset.length) * 100) };
}
