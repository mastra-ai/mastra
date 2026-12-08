import { WorkflowEntityHeaderRoot } from './workflow-entity-header-root';
import { WorkflowEntityHeaderSkeleton } from './workflow-entity-header-skeleton';

/**
 * A workflow's header. The host fetches the workflow and shows `WorkflowEntityHeader.Skeleton` until it has it:
 *
 * ```tsx
 * if (isPending) return <WorkflowEntityHeader.Skeleton workflowId={workflowId} />;
 * return <WorkflowEntityHeader workflowId={workflowId} workflow={workflow} />;
 * ```
 */
export const WorkflowEntityHeader = Object.assign(WorkflowEntityHeaderRoot, {
  Skeleton: WorkflowEntityHeaderSkeleton,
});

export type { WorkflowEntityHeaderProps } from './workflow-entity-header-root';
