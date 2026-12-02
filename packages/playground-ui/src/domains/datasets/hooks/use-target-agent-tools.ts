import { useAgents } from '@mastra/react/hooks/agents';

/** What the hook reads of the dataset; the API serializes these loosely, so they are checked here. */
type TargetDataset = { targetType?: unknown; targetIds?: unknown };

const agentIdsOf = (dataset: TargetDataset | undefined): string[] | undefined => {
  if (dataset?.targetType !== 'agent') return undefined;
  if (!Array.isArray(dataset.targetIds)) return [];
  return dataset.targetIds.filter((id): id is string => typeof id === 'string');
};

/**
 * The tool names of the agents a dataset targets, sorted and deduped, for the trajectory editor of the add-item
 * dialog. Empty without a dataset, or when it targets something else than agents (no agent is fetched then).
 */
export function useTargetAgentTools(dataset: TargetDataset | undefined) {
  const agentIds = agentIdsOf(dataset);
  const { data: agents, isLoading } = useAgents({ queryOptions: { enabled: agentIds !== undefined } });

  const toolNames = [...new Set((agentIds ?? []).flatMap(id => Object.keys(agents?.[id]?.tools ?? {})))].sort();

  return { data: toolNames, isLoading: agentIds !== undefined && isLoading };
}
