import type { GetWorkflowResponse } from '@mastra/client-js';
import type { WorkflowComboboxTriggerProps } from './workflow-combobox-trigger-props';
import { Combobox } from '@/ds/components/Combobox';
import { useLinkComponent } from '@/lib/framework';

export interface WorkflowComboboxProps extends WorkflowComboboxTriggerProps {
  /** The workflows to pick from, by registry key, as the host loaded them. */
  workflows: Record<string, Pick<GetWorkflowResponse, 'name'>>;
  value?: string;
  /** Called with the picked workflow key. When omitted, picking a workflow navigates to it. */
  onValueChange?: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
}

/** Picks a workflow among the ones the host loaded. A workflow without a name goes by its key. */
export function WorkflowCombobox({
  workflows,
  value,
  onValueChange,
  placeholder = 'Select a workflow',
  searchPlaceholder = 'Search workflows',
  emptyText = 'No workflows found.',
  disabled = false,
  ...trigger
}: WorkflowComboboxProps) {
  const { navigate, paths } = useLinkComponent();

  const handleValueChange = (newWorkflowId: string) => {
    if (onValueChange) {
      onValueChange(newWorkflowId);
    } else if (newWorkflowId && newWorkflowId !== value) {
      navigate(paths.workflowLink(newWorkflowId));
    }
  };

  return (
    <Combobox
      {...trigger}
      options={Object.entries(workflows).map(([key, workflow]) => ({ label: workflow.name || key, value: key }))}
      value={value}
      onValueChange={handleValueChange}
      placeholder={placeholder}
      searchPlaceholder={searchPlaceholder}
      emptyText={emptyText}
      disabled={disabled}
    />
  );
}
