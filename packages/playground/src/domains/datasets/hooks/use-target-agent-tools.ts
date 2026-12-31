import { agentToolNames, targetAgentIds } from '@mastra/playground-ui/domains/datasets';
import type { TargetDataset } from '@mastra/playground-ui/domains/datasets';
import { useAgents } from '@mastra/react/hooks/agents';

/**
 * The tool names of the agents a dataset targets, for the trajectory editor of the add-item dialog. Empty
 * without a dataset, or when it targets something else than agents (no agent is fetched then).
 */
export function useTargetAgentTools(dataset: TargetDataset | undefined): string[] {
  const agentIds = dataset ? targetAgentIds(dataset) : undefined;
  const agents = useAgents({ queryOptions: { enabled: agentIds !== undefined } });
  return agentIds && agents.data ? agentToolNames(agentIds, agents.data) : [];
}
