import { CrumbSkeleton, crumbSwitcherTriggerProps } from '@mastra/playground-ui/components/Breadcrumb';
import { CopyButton } from '@mastra/playground-ui/components/CopyButton';
import { WorkflowCombobox } from '@mastra/playground-ui/domains/workflows/components/workflow-combobox';
import { WorkflowComboboxError } from '@mastra/playground-ui/domains/workflows/components/workflow-combobox-error';
import { WorkflowComboboxSkeleton } from '@mastra/playground-ui/domains/workflows/components/workflow-combobox-skeleton';
import { useWorkflows } from '@mastra/react/hooks/workflows';
import { useParams } from 'react-router';

function LoadedWorkflowCrumb({ workflowId }: { workflowId: string }) {
  const { data: workflows, isPending } = useWorkflows();

  if (isPending) return <CrumbSkeleton />;
  // Without the workflow (the list failed to load or doesn't have it), its id names it.
  return workflows?.[workflowId]?.name || workflowId;
}

export function WorkflowCrumb() {
  const { workflowId } = useParams<{ workflowId: string }>();
  if (!workflowId) return null;
  return <LoadedWorkflowCrumb workflowId={workflowId} />;
}

function LoadedWorkflowSwitcher({ workflowId }: { workflowId: string }) {
  const { data: workflows, isPending, error } = useWorkflows();
  const trigger = { ...crumbSwitcherTriggerProps, 'aria-label': 'Switch workflow' };

  if (isPending) return <WorkflowComboboxSkeleton {...trigger} />;
  // A failed reload keeps the workflows it already has.
  if (error && !workflows) return <WorkflowComboboxError {...trigger} error={error} />;
  if (!workflows) return null;
  return <WorkflowCombobox {...trigger} workflows={workflows} value={workflowId} />;
}

/** Switches to another workflow. It lists the workflows and picks the switcher's state. */
export function WorkflowSwitcher() {
  const { workflowId } = useParams<{ workflowId: string }>();
  if (!workflowId) return null;
  return <LoadedWorkflowSwitcher workflowId={workflowId} />;
}

export function WorkflowRunCrumb() {
  const { runId } = useParams<{ runId: string }>();
  if (!runId) return null;

  return runId.split('-')[0];
}

export function WorkflowRunCopyAction() {
  const { runId } = useParams<{ runId: string }>();
  if (!runId) return null;

  return <CopyButton content={runId} tooltip="Copy run id" variant="ghost" size="icon-sm" />;
}
