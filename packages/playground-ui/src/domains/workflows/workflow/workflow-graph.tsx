import type { GetWorkflowResponse } from '@mastra/client-js';
import { ReactFlowProvider } from '@xyflow/react';
import { useContext, useMemo } from 'react';
import { WorkflowRunContext } from '../context/workflow-run-context';
import { WorkflowGraphBoundary } from './workflow-graph-boundary';
import { WorkflowGraphInner } from './workflow-graph-inner';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { WorkflowGraphCanvas, WorkflowGraphPlaceholder } from '@/ds/components/Workflow';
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

const NO_NODES: never[] = [];

/**
 * The canvas while the workflow definition loads: the real canvas (background and zoom controls), inert, under a
 * column shaped like a short graph (start, the input data, two steps, end) where the loaded graph fits itself.
 */
function WorkflowGraphSkeleton() {
  return (
    <div role="status" aria-label="Loading workflow" className="relative size-full">
      <div inert className="size-full">
        <ReactFlowProvider>
          <WorkflowGraphCanvas nodes={NO_NODES} edges={NO_NODES} />
        </ReactFlowProvider>
      </div>
      <div aria-hidden className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center pt-16">
        <SkeletonText className="w-9" />
        <Skeleton className="mt-10 h-7 w-17 rounded-full" />
        <Skeleton className="mt-7 h-30 w-[274px] rounded-xl" />
        <Skeleton className="mt-21 h-30 w-[274px] rounded-xl" />
        <SkeletonText className="mt-25 w-8" />
      </div>
    </div>
  );
}
