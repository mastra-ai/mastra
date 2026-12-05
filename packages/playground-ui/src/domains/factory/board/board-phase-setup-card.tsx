import type { BoardCatalogResponse, InstalledPhaseInfo } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { approvalText, phaseAgentName, phaseModelName, toolLabel } from '../rules/phase-summary';
import { useBoardNavigation } from './board-navigation';
import { Muted, PhaseSetupCard } from './phase-walkthrough';

import type { PhaseOutline } from './phase-walkthrough';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconSettingsSliderHor } from '@/ds/icons/central/IconSettingsSliderHor';

/** A phase as the walkthrough reads it, with Factory's tool labels and approval wording. */
function installedPhaseOutline(phase: InstalledPhaseInfo, agents: BoardCatalogResponse['agents']): PhaseOutline {
  return {
    key: phase.id,
    name: phase.name ?? phase.title,
    kind: phase.kind,
    // The host's agent works the card even when the phase gives it no skill.
    runs: Boolean(phase.skill || phaseAgentName(phase, agents)),
    tools: phase.tools?.map(toolLabel),
    exitTool: phase.exitTool ? { id: phase.exitTool.id, approval: approvalText(phase.exitTool) } : null,
    nextPhases: phase.nextPhases,
  };
}

/**
 * A phase read top to bottom, as the Overview does: the rules that bring cards in, how and who works them, how the work ends,
 * where cards go next. Starting on its own can be switched on its step.
 */
export function BoardPhaseSetupCard({
  boardId,
  phase,
  phases,
  label,
  start,
  rules,
  starts,
  agents,
  modelPacks,
}: {
  boardId: string;
  phase: InstalledPhaseInfo;
  phases: readonly InstalledPhaseInfo[];
  label: string;
  start: string | undefined;
  /** The rules that move cards into the phase: `PhaseArrivalRules`, or its skeleton or error. */
  rules: ReactNode;
  /** How the phase starts: a read-only `StartsToggle`, or one that saves the board. */
  starts: ReactNode;
  /** The catalog's agents. Without them the card names no agent. */
  agents?: BoardCatalogResponse['agents'];
  /** The catalog's model packs. Without them the card names no model. */
  modelPacks?: Pick<BoardCatalogResponse, 'modelPacks' | 'defaultModelPackId'>;
}) {
  const { LinkComponent: Link, boardConfigHref } = useBoardNavigation();
  const agent = phaseAgentName(phase, agents);
  const model = phaseModelName(phase, modelPacks && { ...modelPacks, agents });
  return (
    <PhaseSetupCard
      boardId={boardId}
      label={label}
      phase={installedPhaseOutline(phase, agents)}
      phases={phases.map(candidate => installedPhaseOutline(candidate, agents))}
      actions={
        <Button
          variant="ghost"
          size="icon-sm"
          tooltip="Phase settings"
          render={<Link href={boardConfigHref(boardId, phase.id)} />}
        >
          <IconSettingsSliderHor />
        </Button>
      }
      arrivals={
        <>
          {rules}
          {phase.id === start && <Muted>New cards start here</Muted>}
        </>
      }
      starts={starts}
      agent={
        <>
          {agent && (
            <Txt as="span" variant="caption" tone="ink" className="truncate">
              {agent}
            </Txt>
          )}
          {phase.skill && (
            <Txt as="span" variant="caption" tone="ink" className="truncate">
              {phase.skill}
            </Txt>
          )}
          {model && <Muted>{model}</Muted>}
        </>
      }
    />
  );
}
