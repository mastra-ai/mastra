import type { FilterBarField } from '@mastra/playground-ui/components/FilterBar';
import { targetFilterFields } from '@mastra/playground-ui/domains/datasets';
import type { DatasetTargetType } from '@mastra/playground-ui/domains/datasets';
import { useAgents } from '@mastra/react/hooks/agents';
import { useProcessors } from '@mastra/react/hooks/processors';
import { useWorkflows } from '@mastra/react/hooks/workflows';
import { useScorers } from '@/domains/scores/hooks/use-scorers';

/**
 * The `Target type` + `Target` filter fields of the list pages scoped to an entity (datasets, experiments,
 * review queue). Only the entities of the picked type are loaded.
 */
export function useTargetFilterFields(targetType: DatasetTargetType | ''): FilterBarField[] {
  const { data: agents } = useAgents({ queryOptions: { enabled: targetType === 'agent' } });
  const { data: workflows } = useWorkflows({ queryOptions: { enabled: targetType === 'workflow' } });
  const { data: scorers } = useScorers({ enabled: targetType === 'scorer' });
  const { data: processors } = useProcessors({ queryOptions: { enabled: targetType === 'processor' } });

  return targetFilterFields(targetType, { agents, workflows, scorers, processors });
}
