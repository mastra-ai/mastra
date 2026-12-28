import type { ReactNode } from 'react';

import { WorkflowInformationFloatingPanel } from './workflow-information-floating-panel';

export interface WorkflowInformationProps {
  /** The run: a `WorkflowInformation.RunPanel` holding the run form or the open run. */
  runPanel: ReactNode;
  /** Pinned to the bottom, e.g. `WorkflowRecentRuns`. Left out, the run panel stands alone. */
  recentRuns?: ReactNode;
}

/** The side panel beside a workflow's graph: the run on top, its recent runs at the bottom. */
export function WorkflowInformationLayout({ runPanel, recentRuns }: WorkflowInformationProps) {
  return (
    <div
      data-testid="workflow-information-panel"
      className="workflow-information-panel pointer-events-none flex size-full min-h-0 flex-col gap-2 p-2"
    >
      <WorkflowInformationFloatingPanel className="max-h-[75%] flex-initial">
        {runPanel}
      </WorkflowInformationFloatingPanel>
      {recentRuns && (
        <WorkflowInformationFloatingPanel className="mt-auto max-h-[min(35%,280px)] shrink-0">
          {recentRuns}
        </WorkflowInformationFloatingPanel>
      )}
    </div>
  );
}
