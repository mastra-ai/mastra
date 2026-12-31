import type { GetWorkflowResponse } from '@mastra/client-js';
import { useEntityRequestContext } from '@mastra/playground-ui/domains/request-context/hooks/use-entity-request-context';
import { WorkflowRunContext } from '@mastra/playground-ui/domains/workflows/context/workflow-run-context';
import { WorkflowRunDetail } from '@mastra/playground-ui/domains/workflows/runs/workflow-run-details';
import { WorkflowTrigger } from '@mastra/playground-ui/domains/workflows/workflow/workflow-trigger';
import type { WorkflowTriggerProps } from '@mastra/playground-ui/domains/workflows/workflow/workflow-trigger';
import { useContext } from 'react';

import { usePermissions } from '@/domains/auth/hooks/use-permissions';
import { WorkflowRunActions } from '@/domains/run-options/components/workflow-run-actions';

export interface WorkflowRunContentProps {
  workflowId: string;
  workflow: GetWorkflowResponse;
  /** The run opened from the URL. Left out, the panel holds the form that starts a new run. */
  runId?: string;
}

/** What the run panel holds: the run opened from the URL, or the form that starts a new run. */
export function WorkflowRunContent({ workflowId, workflow, runId }: WorkflowRunContentProps) {
  const [requestContext] = useEntityRequestContext('workflow', workflowId);
  const { canExecute } = usePermissions();
  const {
    createWorkflowRun,
    streamWorkflow,
    resumeWorkflow,
    isStreamingWorkflow,
    isCancellingWorkflowRun,
    cancelWorkflowRun,
    observeWorkflowStream,
  } = useContext(WorkflowRunContext);

  const trigger = {
    workflowId,
    workflow,
    requestContext,
    canExecute: canExecute('workflows'),
    runActions: <WorkflowRunActions workflowId={workflowId} />,
    createWorkflowRun,
    streamWorkflow,
    resumeWorkflow,
    isStreamingWorkflow,
    isCancellingWorkflowRun,
    cancelWorkflowRun,
  } satisfies WorkflowTriggerProps;

  if (runId) {
    return <WorkflowRunDetail {...trigger} runId={runId} observeWorkflowStream={observeWorkflowStream} />;
  }

  return <WorkflowTrigger {...trigger} />;
}
