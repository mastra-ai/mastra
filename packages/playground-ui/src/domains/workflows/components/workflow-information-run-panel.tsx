import type { WorkflowRunStatus } from '@mastra/core/workflows';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { WorkflowRunStatusBadge } from '../workflow/workflow-run-header';
import { WorkflowInformationRunPanelContext } from './workflow-information-run-panel-context';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';

export interface WorkflowInformationRunPanelProps {
  /** The status of the run it holds, shown while the panel is folded away. */
  status?: WorkflowRunStatus;
  /** Next to the title, e.g. `WorkflowInformation.NewRunButton` while a run is open. */
  actions?: ReactNode;
  /** The run form or the open run. It stays mounted while folded, so a draft survives. */
  children: ReactNode;
}

/** "Workflow run": folds the run away, and scrolls it when it is taller than the panel. */
export function WorkflowInformationRunPanel({ status, actions, children }: WorkflowInformationRunPanelProps) {
  const [isOpen, setIsOpen] = useState(true);

  return (
    <WorkflowInformationRunPanelContext value={{ open: () => setIsOpen(true) }}>
      <Collapsible open={isOpen} onOpenChange={setIsOpen} className="min-h-0 flex-1">
        <div className="flex shrink-0 items-center gap-1 pr-2">
          <CollapsibleTrigger variant="column" tone="muted" inset="md" className="min-w-0 flex-1">
            <DisclosureChevron direction="right" className="size-4" />
            <span>Workflow run</span>
            {!isOpen && status && <WorkflowRunStatusBadge status={status} />}
          </CollapsibleTrigger>
          {actions}
        </div>
        <CollapsibleContent keepMounted fill divided>
          <ScrollArea className="min-h-0 flex-1" mask={{ top: false, bottom: false }}>
            <ScrollAreaViewport className="h-full">{children}</ScrollAreaViewport>
          </ScrollArea>
        </CollapsibleContent>
      </Collapsible>
    </WorkflowInformationRunPanelContext>
  );
}
