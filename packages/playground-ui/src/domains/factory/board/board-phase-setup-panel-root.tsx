import type { BoardCatalogResponse, InstalledBoardInfo, InstalledPhaseInfo, IntakeRouteInfo } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { onItsOwn, startsText } from '../rules/phase-summary';
import { BoardPhaseSetupCard } from './board-phase-setup-card';
import { PhaseArrivalRulesError, PhaseArrivalRulesSkeleton } from './phase-arrival-rules-parts';
import { PhaseArrivalRulesRoot } from './phase-arrival-rules-root';
import { phaseArrivals } from './phase-arrivals';
import { StartsToggle } from './starts-toggle';

/** What a phase's setup card shows besides the intake rules: `@mastra/react`'s `usePhaseSetup(...).forPhase(phase)`. */
export interface BoardPhaseSetupValues {
  /** The catalog's boards, naming the board each rule starts from. */
  boards: readonly InstalledBoardInfo[];
  agents?: BoardCatalogResponse['agents'];
  modelPacks?: Pick<BoardCatalogResponse, 'modelPacks' | 'defaultModelPackId'>;
  autoStart: {
    autoStart: boolean;
    autoStartWhen: InstalledPhaseInfo['autoStartWhen'] | null;
    /** Saves the phase switched; absent for someone who can't edit the board. */
    setAutoStart?: (on: boolean) => Promise<unknown>;
  };
}

export interface BoardPhaseSetupPanelFrameProps {
  definition: InstalledBoardInfo;
  phase: InstalledPhaseInfo;
  values: BoardPhaseSetupValues;
}

export interface BoardPhaseSetupPanelProps extends BoardPhaseSetupPanelFrameProps {
  /** The project's intake routes; the panel lists those moving cards into `phase`. */
  intakeRoutes: readonly IntakeRouteInfo[];
}

/** An empty phase's setup: the rules that feed it, how it is worked, and whether it starts on its own. */
export function BoardPhaseSetupPanelRoot({ intakeRoutes, ...frame }: BoardPhaseSetupPanelProps) {
  const { definition, phase, values } = frame;
  const arriving = phaseArrivals(intakeRoutes, definition).get(phase.id) ?? [];
  return (
    <PhaseSetupFrame {...frame}>
      <PhaseArrivalRulesRoot
        boardId={definition.id}
        phaseId={phase.id}
        label={phaseLabel(phase)}
        arriving={arriving}
        boards={values.boards}
      />
    </PhaseSetupFrame>
  );
}

/** The panel while the intake routes load. */
export function BoardPhaseSetupPanelSkeleton(props: BoardPhaseSetupPanelFrameProps) {
  return (
    <PhaseSetupFrame {...props}>
      <PhaseArrivalRulesSkeleton />
    </PhaseSetupFrame>
  );
}

/** The panel once the intake routes failed to load. */
export function BoardPhaseSetupPanelError(props: BoardPhaseSetupPanelFrameProps) {
  return (
    <PhaseSetupFrame {...props}>
      <PhaseArrivalRulesError />
    </PhaseSetupFrame>
  );
}

function phaseLabel(phase: InstalledPhaseInfo) {
  return phase.name ?? phase.title;
}

function PhaseSetupFrame({
  definition,
  phase,
  values,
  children,
}: BoardPhaseSetupPanelFrameProps & { children: ReactNode }) {
  const label = phaseLabel(phase);
  const { autoStart, autoStartWhen, setAutoStart } = values.autoStart;
  return (
    <BoardPhaseSetupCard
      boardId={definition.id}
      phase={phase}
      phases={definition.phases}
      label={label}
      start={definition.initialPhase}
      rules={children}
      starts={
        <StartsToggle
          label={label}
          autoStart={autoStart}
          starts={startsText({ autoStart, autoStartWhen })}
          toggle={autoStart ? onItsOwn('Start automatically', autoStartWhen) : 'Start automatically'}
          onChange={setAutoStart}
        />
      }
      agents={values.agents}
      modelPacks={values.modelPacks}
    />
  );
}
