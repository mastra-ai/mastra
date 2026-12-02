import type {
  DatasetExperiment,
  DatasetExperimentResult,
  DatasetRecord,
  ListDatasetExperimentResultsResponse,
  MastraClient,
} from '@mastra/client-js';

const at = (minute: number) => `2026-08-25T10:${String(minute).padStart(2, '0')}:00.000Z`;

export const DATASET_ID = 'ds-1';
export const EXPERIMENT_ID = 'exp-1';

export const dataset: DatasetRecord = {
  id: DATASET_ID,
  name: 'Dataset One',
  version: 1,
  tags: ['from-dataset'],
  createdAt: at(0),
  updatedAt: at(0),
};

export const experiment: DatasetExperiment = {
  id: EXPERIMENT_ID,
  datasetId: DATASET_ID,
  datasetVersion: 1,
  agentVersion: null,
  targetType: 'agent',
  targetId: 'chef-agent',
  provenance: null,
  runnerAttestation: null,
  experimentSetId: null,
  comparisonId: null,
  variantId: null,
  trialIndex: 0,
  status: 'completed',
  totalItems: 3,
  succeededCount: 3,
  failedCount: 0,
  skippedCount: 0,
  startedAt: at(0),
  completedAt: at(5),
  createdAt: at(0),
  updatedAt: at(5),
};

export const experimentsResponse: Awaited<ReturnType<MastraClient['listExperiments']>> = {
  experiments: [experiment],
  pagination: { total: 1, page: 0, perPage: 100, hasMore: false },
};

/** A workflow result of the experiment (its output is plain text), awaiting review unless told otherwise. */
export const makeResult = (
  id: string,
  input: string,
  overrides: Partial<Pick<DatasetExperimentResult, 'status' | 'tags'>> = {},
): DatasetExperimentResult => ({
  id,
  targetType: 'workflow',
  experimentId: EXPERIMENT_ID,
  itemId: `item-${id}`,
  itemDatasetVersion: 1,
  input,
  output: `output for ${input}`,
  groundTruth: null,
  error: null,
  startedAt: at(0),
  completedAt: at(1),
  retryCount: 0,
  traceId: null,
  status: 'needs-review',
  tags: [],
  scores: [],
  createdAt: at(0),
  ...overrides,
});

export const resultsResponse = (results: DatasetExperimentResult[]): ListDatasetExperimentResultsResponse => ({
  results,
  pagination: { total: results.length, page: 0, perPage: 100, hasMore: false },
});

/** The tags a model proposes for two of the analyzed items. */
export const proposedTagsResponse: Awaited<ReturnType<MastraClient['clusterFailures']>> = {
  clusters: [
    { id: 'cluster-1', label: 'Wrong unit', description: 'Answers in the wrong unit', itemIds: ['r-1', 'r-2'] },
  ],
  proposedTags: [
    { itemId: 'r-1', tags: ['wrong-unit'], reason: 'Answers in cups instead of grams' },
    { itemId: 'r-2', tags: ['wrong-unit', 'too-long'], reason: 'Rambles, then answers in cups' },
  ],
};
