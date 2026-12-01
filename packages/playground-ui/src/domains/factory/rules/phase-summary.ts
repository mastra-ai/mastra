import type { BoardCatalogResponse, InstalledPhaseInfo } from '@mastra/client-js';
import { PHASE_TOOLS } from './board-draft';
import { describeRule } from './condition-fields';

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
 * The agent a phase names when it is not the default: its name, or its id when the host gave it
 * none. The catalog lists the default agent first, and a server older than phase agents lists none.
 */
export function phaseAgentName(
  phase: Pick<InstalledPhaseInfo, 'agentId'>,
  agents: BoardCatalogResponse['agents'],
): string | undefined {
  const defaultAgent = agents?.[0];
  if (!defaultAgent || !phase.agentId || phase.agentId === defaultAgent.id) return undefined;
  return agents?.find(agent => agent.id === phase.agentId)?.name || phase.agentId;
}

export function toolLabel(id: string): string {
  return PHASE_TOOLS.find(tool => tool.id === id)?.label ?? id;
}
