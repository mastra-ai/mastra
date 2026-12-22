import type { GetWorkflowRunByIdResponse, ListWorkflowRunsResponse } from '@mastra/client-js';
import type { AuthCapabilities, AuthenticatedCapabilities } from '@mastra/react/hooks/auth';

import { WORKFLOW_ID } from './workflow';

const RUN_DATE = new Date(2026, 4, 29, 16, 19, 44);

/** A succeeded run as `GET /api/workflows/:workflowId/runs` lists it. */
const listedRun = (runId: string, resourceId?: string): ListWorkflowRunsResponse['runs'][number] => ({
  workflowName: WORKFLOW_ID,
  runId,
  resourceId,
  snapshot: {
    runId,
    status: 'success',
    value: {},
    context: {},
    serializedStepGraph: [],
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    waitingPaths: {},
    timestamp: RUN_DATE.getTime(),
  },
  createdAt: RUN_DATE.toISOString(),
  updatedAt: RUN_DATE.toISOString(),
});

export const OPEN_RUN_ID = 'run-paris';
export const OTHER_RUN_ID = 'run-tenant';

export const noRuns: ListWorkflowRunsResponse = { runs: [], total: 0 };

export const twoRuns: ListWorkflowRunsResponse = {
  runs: [listedRun(OPEN_RUN_ID), listedRun(OTHER_RUN_ID, 'tenant-42')],
  total: 2,
};

export const runsAfterDeletingTheOpenRun: ListWorkflowRunsResponse = {
  runs: [listedRun(OTHER_RUN_ID, 'tenant-42')],
  total: 1,
};

/** The full run behind {@link OPEN_RUN_ID}: its input step carries what the run was started with. */
export const openRun: GetWorkflowRunByIdResponse = {
  runId: OPEN_RUN_ID,
  workflowName: WORKFLOW_ID,
  status: 'success',
  createdAt: RUN_DATE.toISOString(),
  updatedAt: RUN_DATE.toISOString(),
  serializedStepGraph: [],
  steps: {},
  payload: {
    status: 'success',
    output: { city: 'Paris' },
    payload: {},
    startedAt: RUN_DATE.getTime(),
    endedAt: RUN_DATE.getTime(),
  },
};

export const authDisabledCapabilities: AuthCapabilities = { enabled: false, login: null };

export const viewerCapabilities: AuthenticatedCapabilities = {
  enabled: true,
  login: { type: 'credentials' },
  user: { id: 'viewer', name: 'Viewer User', email: 'viewer@example.com' },
  capabilities: { user: true, session: true, sso: false, rbac: true, acl: false },
  access: { roles: ['viewer'], permissions: ['workflows:read'] },
};
