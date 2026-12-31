import { AgentComboboxReloadError } from './agent-combobox-reload-error';
import type { AgentComboboxTriggerProps } from './agent-combobox-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

export interface AgentComboboxErrorProps extends AgentComboboxTriggerProps {
  /** Why the host has no agents to offer. */
  error: Error;
}

/** The agent picker when the agents failed to load. It says why in a toast. */
export function AgentComboboxError({ error, ...trigger }: AgentComboboxErrorProps) {
  return (
    <>
      <AgentComboboxReloadError error={error} />
      <Combobox {...trigger} options={[]} placeholder="Select an agent" disabled />
    </>
  );
}
