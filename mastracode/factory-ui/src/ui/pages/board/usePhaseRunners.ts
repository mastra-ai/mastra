import { useAvailableModelsQuery, useBoardAgents, useBoardModelPacks } from '@mastra/react/hooks/factory';
import { readyModelPacks } from '@mastra/playground-ui/domains/factory';
import type { PanelModelPacks, PhaseRunners } from '@mastra/playground-ui/domains/factory';

/**
 * What a board's phase panel offers to run a phase on. The models load only while a phase panel is open in a project
 * that shares packs: a gateway's catalog has thousands, and the panel shows them on a code agent's working phase.
 */
export function usePhaseRunners(factoryId: string, phaseOpen: boolean): PhaseRunners {
  const agents = useBoardAgents(factoryId).data;
  const packs = useBoardModelPacks(factoryId);
  // A retry in flight shows as loading, not as the old error.
  const modelPacks: PanelModelPacks | undefined =
    packs.data && !packs.isError
      ? readyModelPacks(packs.data)
      : packs.isError && !packs.isFetching
        ? { status: 'error', onRetry: () => void packs.refetch() }
        : { status: 'loading' };
  const offersModels = phaseOpen && modelPacks?.status === 'ready' && modelPacks.packs.length > 0;
  const models = useAvailableModelsQuery({ factoryProjectId: factoryId, enabled: offersModels }).data;
  return { agents, modelPacks, models };
}
