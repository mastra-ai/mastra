import type { AgentComboboxTriggerProps } from './agent-combobox-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

/** The agent picker while the host loads the agents: it cannot be opened yet. */
export function AgentComboboxSkeleton(trigger: AgentComboboxTriggerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Loading agents..." disabled />;
}
