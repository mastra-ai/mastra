import type { PanelAgent, PanelModelPacks } from '../index';
import type { AvailableModelOption } from '../models/model-packs';

/**
 * What the phase panel offers to run a phase on, from the host: the project's agents, the model packs a phase can
 * name, and the models those packs pick from. The panel draws what it is given.
 */
export interface PhaseRunners {
  /** The agents a phase can name, the default first; absent, the panel shows the agent the phase stores. */
  agents?: readonly PanelAgent[];
  /** The packs a phase can name; absent from a host that serves no phase models. */
  modelPacks?: PanelModelPacks;
  /** The models a pack can name; the panel asks for them only on a code agent's working phase. */
  models?: readonly AvailableModelOption[];
}

/**
 * Whether a phase offers models: only a code agent's working phase, in a project sharing packs. A gateway's catalog
 * has thousands of models, so the host reads them only when the open phase offers them.
 */
export function phaseOffersModels(
  phase: { kind?: string; runner?: { agentId?: string } | null },
  { agents, modelPacks }: Pick<PhaseRunners, 'agents' | 'modelPacks'>,
): boolean {
  const agentId = phase.runner?.agentId;
  return (
    phase.kind === 'working' &&
    (agentId === undefined || agentId === agents?.[0]?.id) &&
    modelPacks?.status === 'ready' &&
    modelPacks.packs.length > 0
  );
}
