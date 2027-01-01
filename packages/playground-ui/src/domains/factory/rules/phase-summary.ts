import type { BoardCatalogResponse, InstalledPhaseInfo } from '@mastra/client-js';
import { THINKING_LEVEL_LABELS } from '../models/thinking-levels';
import { describeRule } from './condition-fields';
import { formatModelName } from '@/utils/model';

type CardRule = InstalledPhaseInfo['autoStartWhen'] | null;
type ExitTool = { autoApprove?: boolean; autoApproveWhen?: CardRule };

/** "Starts on its own only if labels contains bug": what happens on its own, and for which cards. */
export function onItsOwn(happens: string, rule: CardRule): string {
  if (!rule || rule.conditions.length === 0) return happens;
  const conditions = describeRule(rule);
  return `${happens} only if ${conditions.charAt(0).toLowerCase()}${conditions.slice(1)}`;
}

export function startsText(phase: { autoStart?: boolean; autoStartWhen?: CardRule }): string {
  return phase.autoStart ? onItsOwn('Starts on its own', phase.autoStartWhen) : 'Started by hand';
}

export function approvalText(exitTool: ExitTool): string {
  return exitTool.autoApprove ? onItsOwn('Approved on its own', exitTool.autoApproveWhen) : 'A person approves it';
}

/**
 * The agent that works a phase: the one it names, else the default. Its name, or its id when the host
 * gave it none. The catalog lists the default agent first, and a server older than phase agents lists none.
 */
export function phaseRunnerName(
  phase: Pick<InstalledPhaseInfo, 'agentId'>,
  agents: BoardCatalogResponse['agents'],
): string | undefined {
  const defaultAgent = agents?.[0];
  if (!defaultAgent) return undefined;
  const agentId = phase.agentId ?? defaultAgent.id;
  return agents?.find(agent => agent.id === agentId)?.name || agentId;
}

/** Who works a card in this phase. Only a working phase runs an agent; a card resting or done has none at work. */
export function agentAtWork(
  phase: Pick<InstalledPhaseInfo, 'agentId' | 'kind'>,
  agents: BoardCatalogResponse['agents'],
): string | undefined {
  return phase.kind === 'working' ? phaseRunnerName(phase, agents) : undefined;
}

/** The agent a phase names when it is not the default, as `phaseRunnerName` words it. */
export function phaseAgentName(
  phase: Pick<InstalledPhaseInfo, 'agentId'>,
  agents: BoardCatalogResponse['agents'],
): string | undefined {
  if (!phase.agentId || phase.agentId === agents?.[0]?.id) return undefined;
  return phaseRunnerName(phase, agents);
}

/**
 * What Factory's code agent runs a phase on, as the phase's Model row words it: a single model with its
 * thinking, a pack, or the default pack. None where the host serves no packs or another agent runs the phase.
 */
export function phaseModelName(
  phase: Pick<InstalledPhaseInfo, 'agentId' | 'model'>,
  catalog: Pick<BoardCatalogResponse, 'agents' | 'modelPacks' | 'defaultModelPackId'> | undefined,
): string | undefined {
  const packs = catalog?.modelPacks;
  if (!packs) return undefined;
  if (phase.agentId && phase.agentId !== catalog?.agents?.[0]?.id) return undefined;
  const { model } = phase;
  // With no shared packs, runs ignore the phase's model, as its Model row says.
  if (packs.length === 0) return model ? 'Ignored, no shared packs' : undefined;
  if (model?.kind === 'model') {
    return `${formatModelName(model.modelId)}, thinking: ${THINKING_LEVEL_LABELS[model.thinkingLevel]}`;
  }
  if (model) return packs.find(pack => pack.id === model.packId)?.name ?? `${model.packId}, not found`;
  const name = packs.find(pack => pack.id === catalog?.defaultModelPackId)?.name;
  if (!name) return undefined;
  return name === 'Default' ? 'Default pack' : `${name} (default)`;
}
