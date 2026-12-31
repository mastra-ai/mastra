import { useEffect } from 'react';
import type { WorkflowComboboxTriggerProps } from './workflow-combobox-trigger-props';
import { Combobox } from '@/ds/components/Combobox';
import { toast } from '@/utils/toast';

export interface WorkflowComboboxErrorProps extends WorkflowComboboxTriggerProps {
  /** Why the host has no workflows to offer. */
  error: Error;
}

/** The workflow picker when the workflows failed to load. It says why in a toast. */
export function WorkflowComboboxError({ error, ...trigger }: WorkflowComboboxErrorProps) {
  useEffect(() => {
    toast.error(`Error loading workflows: ${error.message}`);
  }, [error]);

  return <Combobox {...trigger} options={[]} placeholder="Select a workflow" disabled />;
}
