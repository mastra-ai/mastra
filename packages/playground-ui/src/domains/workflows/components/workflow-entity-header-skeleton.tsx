import { WorkflowIdCopyBadge } from './workflow-id-copy-badge';

import { EntityHeader } from '@/ds/components/EntityHeader';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';

/** The header while the workflow loads: the id is known already, the name and the rest are not. */
export function WorkflowEntityHeaderSkeleton({ workflowId }: { workflowId: string }) {
  return (
    <TooltipProvider>
      <EntityHeader icon={<WorkflowIcon />} title={workflowId} isLoading>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-3">
          <WorkflowIdCopyBadge workflowId={workflowId} />
        </div>
      </EntityHeader>
    </TooltipProvider>
  );
}
