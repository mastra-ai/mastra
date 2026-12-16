import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';

/** The agent picker while the host loads the agents: it cannot be opened yet. */
export function AgentComboboxSkeleton(trigger: ComboboxPickerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Loading agents..." disabled />;
}
