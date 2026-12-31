import type { GetWorkflowResponse } from '@mastra/client-js';

import { WorkflowIdCopyBadge } from './workflow-id-copy-badge';

import { Badge } from '@/ds/components/Badge';
import { EntityHeader } from '@/ds/components/EntityHeader';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconChip } from '@/ds/icons/central/IconChip';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';

export interface WorkflowEntityHeaderProps {
  workflowId: string;
  workflow: GetWorkflowResponse;
}

/** A workflow's name over its id, step count, and what kind of workflow it is. */
export function WorkflowEntityHeaderRoot({ workflowId, workflow }: WorkflowEntityHeaderProps) {
  const stepsCount = Object.keys(workflow.steps).length;

  return (
    <TooltipProvider>
      <EntityHeader icon={<WorkflowIcon />} title={workflow.name || workflowId}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-3">
          <WorkflowIdCopyBadge workflowId={workflowId} />

          <Badge>
            {stepsCount} step{stepsCount === 1 ? '' : 's'}
          </Badge>

          {workflow.isProcessorWorkflow && (
            <Badge icon={<IconChip />} variant="purple">
              Processor
            </Badge>
          )}

          {workflow.origin === 'dynamic' && (
            <Tooltip>
              <TooltipTrigger focusable render={<span />} role="note" aria-label="Dynamic workflow">
                <Badge icon={<IconServer1 />} variant="blue">
                  Dynamic
                </Badge>
              </TooltipTrigger>
              <TooltipContent>Registered via the dynamic-workflows API and saved in storage</TooltipContent>
            </Tooltip>
          )}
        </div>
      </EntityHeader>
    </TooltipProvider>
  );
}
