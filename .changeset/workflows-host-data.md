---
'@mastra/playground-ui': minor
---

The workflow components no longer load anything themselves. Your app loads workflows and runs with the hooks from `@mastra/react/hooks/workflows` and passes them in, and the bigger components are now compound components whose parts you place.

**Why:** each part of a workflow page loads on its own, any app can host these components, and nothing is passed down through several components.

- `WorkflowCombobox` takes the `workflows` to pick from instead of `requestContext`. Show `WorkflowComboboxSkeleton` or `WorkflowComboboxError` while they load or when they fail.
- `WorkflowsList` takes `runCounts` (from `useWorkflowsRunCounts`) and no `isLoading` or `requestContext`. Place `WorkflowsList.Header`, `WorkflowsList.Rows` and `WorkflowsList.NoMatch` in it, and show `WorkflowsList.Skeleton` while the workflows load.
- `WorkflowEntityHeader` takes the `workflow` instead of `requestContext`. Show `WorkflowEntityHeader.Skeleton` until it has loaded.
- `WorkflowInformation` lays out a `runPanel` over `recentRuns`. Put the run form or the open run in `WorkflowInformation.RunPanel`, and pass `WorkflowInformation.NewRunButton` as its `actions` to start a new run.
- New `WorkflowRecentRuns` lists a workflow's runs: `Run` draws a run and asks for confirmation before calling `onDelete`. Pass `onDelete` only to people allowed to delete runs: without it, the run offers no delete. `Skeleton`, `Error`, `Empty`, `Count`, `LoadingMore` and `EndOfList` cover the rest. It replaces the `WorkflowRecentRuns` from `runs/workflow-run-list`, which is removed.
- `WorkflowTrigger` takes `runActions`, a node shown beside the run button, instead of the `runActionsSlot` render prop. Inside it, `useWorkflowRunResourceId()` reads and sets the resource ID the run is created with. Removed `WorkflowRunActionsContext`.

```tsx
// Before
<WorkflowInformation
  workflowId={workflowId}
  initialRunId={runId}
  requestContext={requestContext}
  canExecute={canExecute('workflows')}
  canDelete={canDelete('workflows')}
  runActionsSlot={({ resourceId, setResourceId }) => (
    <RunActions resourceId={resourceId} onResourceIdChange={setResourceId} />
  )}
/>;

// After
import { WorkflowInformation } from '@mastra/playground-ui/domains/workflows/components/workflow-information';
import { WorkflowRecentRuns } from '@mastra/playground-ui/domains/workflows/runs/workflow-recent-runs';
import { WorkflowTrigger } from '@mastra/playground-ui/domains/workflows/workflow/workflow-trigger';
import { useWorkflowRunResourceId } from '@mastra/playground-ui/domains/workflows/workflow/workflow-run-resource-id';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDeleteWorkflowRun, useWorkflowRuns } from '@mastra/react/hooks/workflows';

function RunActions() {
  const { resourceId, setResourceId } = useWorkflowRunResourceId();
  return <ResourceIdField value={resourceId} onChange={setResourceId} />;
}

function RecentRuns({ workflowId, canDelete }: { workflowId: string; canDelete: boolean }) {
  const { data: runs, isPending, error, hasNextPage, setEndOfListElement } = useWorkflowRuns({ workflowId });
  const { mutateAsync: deleteRun } = useDeleteWorkflowRun({ workflowId });
  // `navigate` and `paths` come from the host's `LinkComponentProvider`, which the run links already need.
  const { navigate, paths } = useLinkComponent();

  // Each deletion awaits its own request, so each outcome is reported. A run that failed stays listed to try again;
  // a deleted run goes back to the workflow, so a deleted open run does not stay on screen.
  const deleteOrReport = async (runId: string) => {
    try {
      await deleteRun({ runId });
    } catch {
      toast.error('Failed to delete workflow run');
      return;
    }
    toast.success('Workflow run deleted successfully');
    navigate(paths.workflowLink(workflowId));
  };

  if (isPending)
    return (
      <WorkflowRecentRuns>
        <WorkflowRecentRuns.Skeleton />
      </WorkflowRecentRuns>
    );
  if (error && !runs)
    return (
      <WorkflowRecentRuns>
        <WorkflowRecentRuns.Error />
      </WorkflowRecentRuns>
    );
  if (!runs?.length)
    return (
      <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={0} />}>
        <WorkflowRecentRuns.Empty />
      </WorkflowRecentRuns>
    );

  return (
    <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={runs.length} hasMore={hasNextPage} />}>
      <WorkflowRecentRuns.List>
        {runs.map(run => (
          <WorkflowRecentRuns.Run
            key={run.runId}
            workflowId={workflowId}
            run={run}
            onDelete={canDelete ? () => void deleteOrReport(run.runId) : undefined}
          />
        ))}
        <WorkflowRecentRuns.EndOfList ref={setEndOfListElement} />
      </WorkflowRecentRuns.List>
    </WorkflowRecentRuns>
  );
}

// `result`, `runId` and `clearData` come from the run state (`WorkflowRunContext`).
<WorkflowInformation
  runPanel={
    <WorkflowInformation.RunPanel
      status={result?.status}
      actions={runId ? <WorkflowInformation.NewRunButton workflowId={workflowId} onClick={clearData} /> : undefined}
    >
      <WorkflowTrigger {...triggerProps} runActions={<RunActions />} />
    </WorkflowInformation.RunPanel>
  }
  recentRuns={<RecentRuns workflowId={workflowId} canDelete={canDelete('workflows')} />}
/>;
```
