import { CrumbSkeleton, crumbSwitcherTriggerProps } from '@mastra/playground-ui/components/Breadcrumb';
import { AgentCombobox } from '@mastra/playground-ui/domains/agents/agent-combobox';
import { AgentComboboxError } from '@mastra/playground-ui/domains/agents/agent-combobox-error';
import { AgentComboboxSkeleton } from '@mastra/playground-ui/domains/agents/agent-combobox-skeleton';
import { useAgents } from '@mastra/react/hooks/agents';
import { useParams } from 'react-router';

export function AgentCrumb() {
  const { agentId } = useParams<{ agentId: string }>();
  const { data: agents, isPending } = useAgents();
  if (!agentId) return null;
  if (isPending) return <CrumbSkeleton />;

  // Without the agent (the list failed to load or doesn't have it), its id names it.
  return agents?.[agentId]?.name || agentId;
}

function LoadedAgentSwitcher({ agentId }: { agentId: string }) {
  const { data: agents, isPending, error } = useAgents();
  const trigger = { ...crumbSwitcherTriggerProps, 'aria-label': 'Switch agent' };

  if (isPending) return <AgentComboboxSkeleton {...trigger} />;
  // A failed reload keeps the agents it already has.
  if (error && !agents) return <AgentComboboxError {...trigger} error={error} />;
  if (!agents) return null;
  return <AgentCombobox {...trigger} agents={agents} value={agentId} />;
}

/** Switches to another agent. It lists the agents and picks the switcher's state. */
export function AgentSwitcher() {
  const { agentId } = useParams<{ agentId: string }>();
  if (!agentId) return null;
  return <LoadedAgentSwitcher agentId={agentId} />;
}
