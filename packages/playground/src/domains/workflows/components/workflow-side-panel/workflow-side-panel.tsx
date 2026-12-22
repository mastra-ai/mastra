import type { GetWorkflowResponse } from '@mastra/client-js';
import { WorkflowInformation } from '@mastra/playground-ui/domains/workflows/components/workflow-information';
import { WorkflowRunContext } from '@mastra/playground-ui/domains/workflows/context/workflow-run-context';
import { useContext } from 'react';

import { WorkflowRecentRunsPanel } from '../workflow-recent-runs/workflow-recent-runs-panel';
import { openRunId } from './open-run-id';
import { WorkflowNewRunButton } from './workflow-new-run-button';
import { WorkflowRunContent } from './workflow-run-content';
import { WorkflowRunPanel } from './workflow-run-panel';

export interface WorkflowSidePanelProps {
  workflowId: string;
  workflow: GetWorkflowResponse;
  /** The run opened from the URL. */
  runId?: string;
}

/** Beside the graph: the run form or the open run, over the workflow's recent runs. */
export function WorkflowSidePanel({ workflowId, workflow, runId }: WorkflowSidePanelProps) {
  const { runId: liveRunId } = useContext(WorkflowRunContext);
  const activeRunId = openRunId({ urlRunId: runId, liveRunId });

  return (
    <WorkflowInformation
      runPanel={
        <WorkflowRunPanel actions={activeRunId ? <WorkflowNewRunButton workflowId={workflowId} /> : undefined}>
          <WorkflowRunContent workflowId={workflowId} workflow={workflow} runId={runId} />
        </WorkflowRunPanel>
      }
      recentRuns={<WorkflowRecentRunsPanel workflowId={workflowId} activeRunId={activeRunId} />}
    />
  );
}
