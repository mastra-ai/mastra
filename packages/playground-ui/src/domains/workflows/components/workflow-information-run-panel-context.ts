import { createContext, useContext } from 'react';

export interface WorkflowInformationRunPanelContextValue {
  /** Unfolds the panel, e.g. when a new run starts while it is collapsed. */
  open: () => void;
}

export const WorkflowInformationRunPanelContext = createContext<WorkflowInformationRunPanelContextValue | undefined>(
  undefined,
);

export function useWorkflowInformationRunPanel(): WorkflowInformationRunPanelContextValue {
  const value = useContext(WorkflowInformationRunPanelContext);
  if (!value) {
    throw new Error('useWorkflowInformationRunPanel must be used inside WorkflowInformation.RunPanel');
  }
  return value;
}
