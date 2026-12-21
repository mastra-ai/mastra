import { WorkflowInformation } from '@mastra/playground-ui/domains/workflows/components/workflow-information';
import { WorkflowRunContext } from '@mastra/playground-ui/domains/workflows/context/workflow-run-context';
import { useContext } from 'react';
import type { ReactNode } from 'react';

export interface WorkflowRunPanelProps {
  actions?: ReactNode;
  children: ReactNode;
}

/** The "Workflow run" panel, showing the status of the run on the page while it is folded away. */
export function WorkflowRunPanel({ actions, children }: WorkflowRunPanelProps) {
  const { result } = useContext(WorkflowRunContext);

  return (
    <WorkflowInformation.RunPanel status={result?.status} actions={actions}>
      {children}
    </WorkflowInformation.RunPanel>
  );
}
