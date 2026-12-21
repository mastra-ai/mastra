import type { DatasetExperiment } from '@mastra/client-js';
import {
  EXPERIMENT_DATASET_COLUMN,
  EXPERIMENT_DESCRIPTION_COLUMN,
  EXPERIMENT_DETAIL_COLUMNS,
  EXPERIMENT_NAME_COLUMN,
  EXPERIMENT_USAGE_COLUMNS,
} from '../experiment-columns';
import { scoreSearch } from '@/lib/search/search-score';
import { getShortId } from '@/utils/id';

/** The filters the experiments toolbar sets; `'all'` leaves a status or dataset unfiltered. */
export interface ExperimentsListFilters {
  search: string;
  statusFilter: string;
  datasetFilter: string;
}

const NO_DATASET_NAMES: ReadonlyMap<string, string> = new Map();

/** The experiment's dataset as a row shows it: its name when the host knows it, else its short id. */
export function datasetLabel(experiment: DatasetExperiment, datasetNames: ReadonlyMap<string, string>): string {
  if (!experiment.datasetId) return '—';
  return datasetNames.get(experiment.datasetId) ?? getShortId(experiment.datasetId) ?? experiment.datasetId;
}

/** The experiments matching the search (name, id, dataset name, target), the status and the dataset. */
export function filterExperiments(
  experiments: DatasetExperiment[],
  { search, statusFilter, datasetFilter }: ExperimentsListFilters,
  datasetNames: ReadonlyMap<string, string> = NO_DATASET_NAMES,
): DatasetExperiment[] {
  return experiments.filter(experiment => {
    const datasetName = experiment.datasetId ? (datasetNames.get(experiment.datasetId) ?? '') : '';
    const keywords = [experiment.id, datasetName, experiment.targetId ?? ''];
    const matchesSearch = scoreSearch(experiment.name ?? experiment.id, search, keywords) > 0;
    const matchesStatus = statusFilter === 'all' || experiment.status === statusFilter;
    const matchesDataset = datasetFilter === 'all' || experiment.datasetId === datasetFilter;
    return matchesSearch && matchesStatus && matchesDataset;
  });
}

const createdAtMs = (experiment: DatasetExperiment) =>
  experiment.createdAt ? new Date(experiment.createdAt).getTime() : 0;

/** The experiments newest first, for a host that does not sort them server-side. */
export function newestFirst(experiments: DatasetExperiment[]): DatasetExperiment[] {
  return experiments.toSorted((a, b) => createdAtMs(b) - createdAtMs(a));
}

const BASE_COLUMNS = `${EXPERIMENT_NAME_COLUMN} ${EXPERIMENT_DESCRIPTION_COLUMN} ${EXPERIMENT_DATASET_COLUMN} ${EXPERIMENT_DETAIL_COLUMNS}`;

/** The grid columns; the trailing `auto` track hosts the row actions (delete). */
export function experimentsListColumns({ showUsage }: { showUsage: boolean }): string {
  return showUsage ? `${BASE_COLUMNS} ${EXPERIMENT_USAGE_COLUMNS} auto` : `${BASE_COLUMNS} auto`;
}
