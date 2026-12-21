import { createContext, useContext } from 'react';

/** The resource the next run is attributed to, as `WorkflowTrigger` keeps it per workflow. */
export interface WorkflowRunResourceId {
  resourceId: string;
  setResourceId: (resourceId: string) => void;
}

export const WorkflowRunResourceIdContext = createContext<WorkflowRunResourceId | undefined>(undefined);

/** For a node given to `WorkflowTrigger`'s `runActions`: reads and changes the resource of the next run. */
export function useWorkflowRunResourceId(): WorkflowRunResourceId {
  const value = useContext(WorkflowRunResourceIdContext);
  if (!value) {
    throw new Error('useWorkflowRunResourceId must be used inside the runActions of a WorkflowTrigger');
  }
  return value;
}
