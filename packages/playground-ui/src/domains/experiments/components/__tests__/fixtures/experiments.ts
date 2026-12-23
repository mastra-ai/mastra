import type { DatasetExperiment, MastraClient } from '@mastra/client-js';

// Empty registries for the target-resolution queries the experiment top area
// fires (agents / workflows / scorers). The name/description under test come
// from the experiment itself, so these can be empty.
export { noAgents, noProcessors, noScorers, noWorkflows } from './target-registries';

const base: DatasetExperiment = {
  id: 'a1b2c3d4-0000-0000-0000-000000000001',
  datasetId: 'dataset-1',
  datasetVersion: 1,
  agentVersion: null,
  targetType: 'agent',
  targetId: 'example-entity-extraction-agent',
  name: 'entity-extraction / model-a',
  description: 'Entity extraction evaluation using Model A',
  status: 'completed',
  totalItems: 10,
  succeededCount: 10,
  failedCount: 0,
  skippedCount: 0,
  startedAt: '2026-07-01T10:00:00.000Z',
  completedAt: '2026-07-01T10:05:00.000Z',
  createdAt: '2026-07-01T10:00:00.000Z',
  updatedAt: '2026-07-01T10:05:00.000Z',
};

/** `experiments[1]`: the second named experiment, an hour newer than the first. */
export const modelBExperiment: DatasetExperiment = {
  ...base,
  id: 'e5f6a7b8-0000-0000-0000-000000000002',
  name: 'entity-extraction / model-b',
  description: 'Entity extraction evaluation using Model B',
  createdAt: '2026-07-01T11:00:00.000Z',
};

/** `experiments[2]`: no name, labelled by its short id. */
export const namelessExperiment: DatasetExperiment = {
  ...base,
  id: 'c0ffee00-0000-0000-0000-000000000003',
  name: undefined,
  description: undefined,
  createdAt: '2026-07-01T12:00:00.000Z',
};

/** `experiments[3]`: a blank name, which nothing rejects server-side. */
export const blankNamedExperiment: DatasetExperiment = {
  ...base,
  id: 'b1a11c00-0000-0000-0000-000000000004',
  name: '',
  description: undefined,
  createdAt: '2026-07-01T13:00:00.000Z',
};

/** Two named experiments, one unnamed and one blank-named, to exercise labels and search. */
export const experiments: DatasetExperiment[] = [base, modelBExperiment, namelessExperiment, blankNamedExperiment];

/** Completed run: 10:00 → 10:05, 10 items. Same as `experiments[0]`. */
export const completedExperiment: DatasetExperiment = base;

/** `experiments[0]` with 3 of its 10 items errored. */
export const experimentWithErrors: DatasetExperiment = { ...base, succeededCount: 7, failedCount: 3 };

/** `experiments[0]` while it is still running. */
export const runningExperiment: DatasetExperiment = { ...base, status: 'running', completedAt: null };

/** `experiments[0]` with a blank name, labelled by its short id. */
export const unnamedExperiment: DatasetExperiment = { ...base, name: '' };

type ListExperimentsResponse = Awaited<ReturnType<MastraClient['listExperiments']>>;
type ReviewSummaryResponse = Awaited<ReturnType<MastraClient['getExperimentReviewSummary']>>;

export const buildListExperimentsResponse = (list: DatasetExperiment[]): ListExperimentsResponse => ({
  experiments: list,
  pagination: { total: list.length, page: 0, perPage: 50, hasMore: false },
});

export const emptyReviewSummary: ReviewSummaryResponse = { counts: [] };
