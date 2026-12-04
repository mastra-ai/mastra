import type { GetAgentResponse } from '@mastra/client-js';

/** What is read of a dataset; the API serializes these loosely, so they are checked here. */
export type TargetDataset = { targetType?: unknown; targetIds?: unknown };

/** The ids of the agents a dataset targets, or `undefined` when it targets something else than agents. */
export function targetAgentIds(dataset: TargetDataset): string[] | undefined {
  if (dataset.targetType !== 'agent') return undefined;
  if (!Array.isArray(dataset.targetIds)) return [];
  return dataset.targetIds.filter((id): id is string => typeof id === 'string');
}

/** The tool names of the given agents, sorted and deduped, e.g. the trajectory steps of the add-item dialog. */
export function agentToolNames(
  agentIds: readonly string[],
  agents: Record<string, Pick<GetAgentResponse, 'tools'>>,
): string[] {
  return [...new Set(agentIds.flatMap(id => Object.keys(agents[id]?.tools ?? {})))].sort();
}
