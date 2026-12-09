import type { WorkflowComboboxTriggerProps } from './workflow-combobox-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

/** The workflow picker while the host loads the workflows. */
export function WorkflowComboboxSkeleton(trigger: WorkflowComboboxTriggerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Loading workflows..." disabled />;
}
