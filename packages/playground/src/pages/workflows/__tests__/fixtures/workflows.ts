import type { GetWorkflowResponse, ListWorkflowRunCountsResponse } from '@mastra/client-js';

const workflow = (name: string, description: string): GetWorkflowResponse => ({
  name,
  description,
  stepGraph: [],
  inputSchema: '{}',
  outputSchema: '{}',
  stateSchema: '{}',
  steps: {},
  allSteps: {},
});

/** What `GET /api/workflows` answers: the registered workflows by registry key. */
export const listedWorkflows: Record<string, GetWorkflowResponse> = {
  prdFixProduct: workflow('prd-fix-product', 'Bug pipeline'),
  engRunner: workflow('eng-runner', 'Long running ticket shipper'),
};

export const noWorkflows: Record<string, GetWorkflowResponse> = {};

/** Server-aggregated counts, keyed by registry key, as `GET /api/workflows/run-counts` answers. */
export const runCounts: ListWorkflowRunCountsResponse = {
  prdFixProduct: { running: 0, suspended: 2 },
  engRunner: { running: 3, suspended: 0 },
};
