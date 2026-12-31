import { CrumbSkeleton, crumbSwitcherTriggerProps } from '@mastra/playground-ui/components/Breadcrumb';
import { AgentCombobox } from '@mastra/playground-ui/domains/agents/agent-combobox';
import { AgentComboboxError } from '@mastra/playground-ui/domains/agents/agent-combobox-error';
import { AgentComboboxReloadError } from '@mastra/playground-ui/domains/agents/agent-combobox-reload-error';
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
  if (error && !agents) return <AgentComboboxError {...trigger} error={error} />;
  if (!agents) return null;
  // A failed reload keeps the agents on screen, says why, and locks the picker until a reload succeeds.
  return (
    <>
      {error ? <AgentComboboxReloadError error={error} /> : null}
      <AgentCombobox {...trigger} agents={agents} value={agentId} disabled={Boolean(error)} />
    </>
  );
}

/** Switches to another agent. It lists the agents and picks the switcher's state. */
export function AgentSwitcher() {
  const { agentId } = useParams<{ agentId: string }>();
  if (!agentId) return null;
  return <LoadedAgentSwitcher agentId={agentId} />;
}
