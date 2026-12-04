import type { GetWorkflowResponse } from '@mastra/client-js';
import { ReactFlowProvider } from '@xyflow/react';
import { useContext, useMemo } from 'react';
import { WorkflowRunContext } from '../context/workflow-run-context';
import { WorkflowGraphBoundary } from './workflow-graph-boundary';
import { WorkflowGraphInner } from './workflow-graph-inner';
import { Skeleton } from '@/ds/components/Skeleton';
import { WorkflowCanvasInsetContext, WorkflowGraphPlaceholder } from '@/ds/components/Workflow';
import { lodashTitleCase } from '@/utils/string';

export interface WorkflowGraphProps {
  workflowId: string;
  isLoading?: boolean;
  workflow?: GetWorkflowResponse;
  requestContext: Record<string, any>;
}

export function WorkflowGraph({ workflowId, workflow, isLoading, requestContext }: WorkflowGraphProps) {
  const { runSnapshot, snapshot } = useContext(WorkflowRunContext);
  const stepGraph = runSnapshot?.serializedStepGraph ?? snapshot?.serializedStepGraph ?? workflow?.stepGraph;
  const layoutKey = useMemo(() => `${workflowId}:${JSON.stringify(stepGraph)}`, [workflowId, stepGraph]);

  if (isLoading) return <WorkflowGraphSkeleton />;
  if (!workflow || !stepGraph) return <WorkflowGraphPlaceholder workflowName={lodashTitleCase(workflowId)} />;

  return (
    <ReactFlowProvider key={layoutKey}>
      <WorkflowGraphBoundary stepGraph={stepGraph}>
        <WorkflowGraphInner stepGraph={stepGraph} requestContext={requestContext} />
      </WorkflowGraphBoundary>
    </ReactFlowProvider>
  );
}

/**
 * The canvas while the workflow definition loads: a short column of step cards, centred in the part of the canvas the
 * information panel leaves visible, the way the loaded graph fits itself.
 */
function WorkflowGraphSkeleton() {
  const inset = useContext(WorkflowCanvasInsetContext);
  return (
    <div
      role="status"
      aria-label="Loading workflow"
      className="flex h-full flex-col items-center justify-center gap-12"
      style={{ paddingLeft: inset }}
    >
      {[0, 1, 2].map(index => (
        <Skeleton key={index} aria-hidden className="h-14 w-[274px] rounded-xl" />
      ))}
    </div>
  );
}
