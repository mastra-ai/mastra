import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDeleteWorkflowRun } from '@mastra/react/hooks/workflows';

/** Deletes a run of the workflow, says how it went, and goes back to the workflow once it is gone. */
export function useDeleteRun(workflowId: string): (runId: string) => void {
  const { mutate } = useDeleteWorkflowRun({ workflowId });
  const { navigate, paths } = useLinkComponent();

  return runId =>
    mutate(
      { runId },
      {
        onSuccess: () => {
          toast.success('Workflow run deleted successfully');
          navigate(paths.workflowLink(workflowId));
        },
        onError: () => toast.error('Failed to delete workflow run'),
      },
    );
}
