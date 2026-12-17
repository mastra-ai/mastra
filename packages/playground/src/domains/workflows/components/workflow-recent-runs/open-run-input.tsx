import { WorkflowRecentRuns } from '@mastra/playground-ui/domains/workflows/runs/workflow-recent-runs';
import { useWorkflowRun } from '@mastra/react/hooks/workflows';

/** The input of the open run, under its row. The list only carries summaries, so the full run is fetched. */
export function OpenRunInput({ workflowId, runId }: { workflowId: string; runId: string }) {
  const { data: run } = useWorkflowRun({ workflowId, runId });

  // The preview is extra to the row: nothing shows while the run loads, if it fails to, or if it has no input.
  if (!run) return null;

  return <WorkflowRecentRuns.RunInput input={run.payload} />;
}
