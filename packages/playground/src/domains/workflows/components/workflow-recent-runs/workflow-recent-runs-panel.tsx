import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';
import { WorkflowRecentRuns } from '@mastra/playground-ui/domains/workflows/runs/workflow-recent-runs';
import { useWorkflowRuns } from '@mastra/react/hooks/workflows';

import { OpenRunInput } from './open-run-input';
import { useDeleteRun } from './use-delete-run';
import { usePermissions } from '@/domains/auth/hooks/use-permissions';

export interface WorkflowRecentRunsPanelProps {
  workflowId: string;
  /** The run open on the page: its row is marked and previews its input. */
  activeRunId?: string;
}

/** The workflow's run history, newest first, loading older runs as the list scrolls to its end. */
export function WorkflowRecentRunsPanel({ workflowId, activeRunId }: WorkflowRecentRunsPanelProps) {
  const {
    data: runs,
    isPending,
    error,
    hasNextPage,
    isFetchingNextPage,
    setEndOfListElement,
  } = useWorkflowRuns({ workflowId, summary: true });
  const deleteRun = useDeleteRun(workflowId);
  const { canDelete } = usePermissions();

  if (isPending) {
    return (
      <WorkflowRecentRuns>
        <WorkflowRecentRuns.Skeleton />
      </WorkflowRecentRuns>
    );
  }

  if (error && !runs) {
    return (
      <WorkflowRecentRuns>
        <WorkflowRecentRuns.Error />
      </WorkflowRecentRuns>
    );
  }

  if (!runs || runs.length === 0) {
    return (
      <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={0} />}>
        <WorkflowRecentRuns.Empty />
      </WorkflowRecentRuns>
    );
  }

  const canDeleteRuns = canDelete('workflows');

  return (
    <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={runs.length} hasMore={hasNextPage} />}>
      <WorkflowRecentRuns.List>
        {runs.map(run => (
          <WorkflowRecentRuns.Run
            key={run.runId}
            workflowId={workflowId}
            run={run}
            isActive={run.runId === activeRunId}
            onDelete={canDeleteRuns ? () => void deleteRun(run.runId) : undefined}
          >
            {run.runId === activeRunId && <OpenRunInput workflowId={workflowId} runId={run.runId} />}
          </WorkflowRecentRuns.Run>
        ))}
        <WorkflowRecentRuns.EndOfList ref={setEndOfListElement} />
      </WorkflowRecentRuns.List>
      <LoadingMore loading={isFetchingNextPage} label="Loading more runs" />
    </WorkflowRecentRuns>
  );
}
