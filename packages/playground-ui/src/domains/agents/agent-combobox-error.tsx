import { useEffect } from 'react';
import type { AgentComboboxTriggerProps } from './agent-combobox-trigger-props';
import { Combobox } from '@/ds/components/Combobox';
import { toast } from '@/utils/toast';

export interface AgentComboboxErrorProps extends AgentComboboxTriggerProps {
  /** Why the host has no agents to offer. */
  error: Error;
}

/** The agent picker when the agents failed to load. It says why in a toast. */
export function AgentComboboxError({ error, ...trigger }: AgentComboboxErrorProps) {
  useEffect(() => {
    toast.error(`Error loading agents: ${error.message}`);
  }, [error]);

  return <Combobox {...trigger} options={[]} placeholder="Select an agent" disabled />;
}
