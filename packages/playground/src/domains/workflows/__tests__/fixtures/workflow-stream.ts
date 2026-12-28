import type { StreamVNextChunkType } from '@mastra/client-js';

import { WORKFLOW_ID } from './workflow';

export const LIVE_RUN_ID = 'live-run';

/** What `POST /api/workflows/:workflowId/stream` answers for a run that succeeds at once. */
export const succeededRunChunks: StreamVNextChunkType[] = [
  { type: 'workflow-start', runId: LIVE_RUN_ID, from: 'WORKFLOW', payload: { workflowId: WORKFLOW_ID } },
  {
    type: 'workflow-finish',
    runId: LIVE_RUN_ID,
    from: 'WORKFLOW',
    payload: {
      workflowStatus: 'success',
      output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      metadata: {},
    },
  },
];
