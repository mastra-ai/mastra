import type { GetAgentResponse } from '@mastra/client-js';
import type { AgentComboboxTriggerProps } from './agent-combobox-trigger-props';
import { Combobox } from '@/ds/components/Combobox';
import { useLinkComponent } from '@/lib/framework';

export interface AgentComboboxProps extends AgentComboboxTriggerProps {
  /** The agents to pick from, by registry key, as the host loaded them. */
  agents: Record<string, Pick<GetAgentResponse, 'name'>>;
  value?: string;
  /** Called with the picked agent key. When omitted, picking another agent navigates to it. */
  onValueChange?: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
}

/** Picks an agent among the ones the host loaded. An agent without a name goes by its key. */
export function AgentCombobox({
  agents,
  value,
  onValueChange,
  placeholder = 'Select an agent',
  searchPlaceholder = 'Search agents',
  emptyText = 'No agents found.',
  disabled = false,
  ...trigger
}: AgentComboboxProps) {
  const { navigate, paths } = useLinkComponent();

  const handleValueChange = (newAgentId: string) => {
    if (onValueChange) {
      onValueChange(newAgentId);
    } else if (newAgentId && newAgentId !== value) {
      navigate(paths.agentLink(newAgentId));
    }
  };

  return (
    <Combobox
      {...trigger}
      options={Object.entries(agents).map(([key, agent]) => ({ label: agent.name || key, value: key }))}
      value={value}
      onValueChange={handleValueChange}
      placeholder={placeholder}
      searchPlaceholder={searchPlaceholder}
      emptyText={emptyText}
      disabled={disabled}
    />
  );
}
