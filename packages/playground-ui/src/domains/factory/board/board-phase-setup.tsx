import type { BoardCatalogResponse, InstalledPhaseInfo } from '@mastra/client-js';
import { approvalText, phaseAgentName, startsText } from '../rules/phase-summary';
import { ruleCount } from '../rules/rule-lanes';
import { useBoardNavigation } from './board-navigation';
import { PhaseSetup } from './phase-setup';
import type { PhaseSetupHandle } from './phase-setup';

export function BoardPhaseSetup({
  handle,
  boardId,
  phase,
  arriving,
  agents,
}: {
  handle: PhaseSetupHandle;
  boardId: string;
  phase: InstalledPhaseInfo;
  /** How many live rules move cards into the phase (`phaseArrivals`). */
  arriving: number;
  /** The catalog's agents. Without them the summary names no agent. */
  agents?: BoardCatalogResponse['agents'];
}) {
  const { LinkComponent, boardConfigHref } = useBoardNavigation();
  const { skill, autoStart, exitTool } = phase;
  const label = phase.name ?? phase.title;
  const agent = phaseAgentName(phase, agents);
  const runs = [skill, agent && `on ${agent}`].filter(Boolean).join(' ');
  const summary = [
    arriving && `${ruleCount(arriving)} ${arriving === 1 ? 'moves' : 'move'} cards into ${label}.`,
    runs && `${label} runs ${runs}. ${startsText(phase)}.`,
    exitTool && `${label} ends when ${exitTool.id} succeeds. ${approvalText(exitTool)}.`,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <PhaseSetup
      handle={handle}
      phaseId={phase.id}
      href={boardConfigHref(boardId, phase.id)}
      summary={summary}
      arriving={arriving}
      agent={!!runs}
      autoStart={!!autoStart}
      exitTool={!!exitTool}
      LinkComponent={LinkComponent}
    />
  );
}
