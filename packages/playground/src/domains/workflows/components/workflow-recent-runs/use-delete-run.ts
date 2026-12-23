import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDeleteWorkflowRun } from '@mastra/react/hooks/workflows';

/**
 * Deletes a run of the workflow, says how it went, and goes back to the workflow once it is gone. Each deletion
 * awaits its own request, so one confirmed while another is on its way still reports its own outcome.
 */
export function useDeleteRun(workflowId: string): (runId: string) => Promise<void> {
  const { mutateAsync } = useDeleteWorkflowRun({ workflowId });
  const { navigate, paths } = useLinkComponent();

  return async runId => {
    try {
      await mutateAsync({ runId });
    } catch {
      toast.error('Failed to delete workflow run');
      return;
    }
    toast.success('Workflow run deleted successfully');
    navigate(paths.workflowLink(workflowId));
  };
}
