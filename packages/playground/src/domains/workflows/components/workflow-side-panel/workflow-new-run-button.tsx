import { WorkflowInformation } from '@mastra/playground-ui/domains/workflows/components/workflow-information';
import { useWorkflowSelectedStep } from '@mastra/playground-ui/domains/workflows/context/use-workflow-selected-step';
import { WorkflowRunContext } from '@mastra/playground-ui/domains/workflows/context/workflow-run-context';
import { useContext } from 'react';

/** Leaves the open run for a new one: the page drops the run's state and its selected step. */
export function WorkflowNewRunButton({ workflowId }: { workflowId: string }) {
  const { clearData } = useContext(WorkflowRunContext);
  const { setSelectedStepId } = useWorkflowSelectedStep();

  const startNewRun = () => {
    clearData();
    setSelectedStepId(null);
  };

  return <WorkflowInformation.NewRunButton workflowId={workflowId} onClick={startNewRun} />;
}
