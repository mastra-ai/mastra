import { AgentComboboxReloadError } from './agent-combobox-reload-error';
import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';

export interface AgentComboboxErrorProps extends ComboboxPickerProps {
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
