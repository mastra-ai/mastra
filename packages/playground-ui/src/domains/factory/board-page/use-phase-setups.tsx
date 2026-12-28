import type { InstalledBoardInfo, InstalledPhaseInfo, IntakeRouteInfo } from '@mastra/client-js';
import { Fragment, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { BoardPhaseSetup, PhaseSetupHoverCard, phaseArrivals } from '../index';

import type { BoardChromeData } from './board-content-types';
import { createHoverCardHandle } from '@/ds/components/HoverCard';

const NO_ROUTES: readonly IntakeRouteInfo[] = [];

/**
 * Each phase's setup in its header, and the card it opens on hover: the host's `phaseSetup` for the
 * phase last hovered. `hoverCard` renders once beside the phases.
 */
export function usePhaseSetups(
  definition: InstalledBoardInfo,
  data: BoardChromeData,
  phaseSetup: (phase: InstalledPhaseInfo) => ReactNode,
): { setupFor: (phase: InstalledPhaseInfo) => ReactNode; hoverCard: ReactNode } {
  const [handle] = useState(() => createHoverCardHandle<string>());
  const arrivals = useMemo(
    () => phaseArrivals(data.intakeRoutes ?? NO_ROUTES, definition),
    [data.intakeRoutes, definition],
  );
  return {
    setupFor: phase => (
      <BoardPhaseSetup
        handle={handle}
        boardId={definition.id}
        phase={phase}
        arriving={arrivals.get(phase.id)?.length ?? 0}
        agents={data.agents}
      />
    ),
    hoverCard: (
      <PhaseSetupHoverCard handle={handle}>
        {payload => {
          const phase = definition.phases.find(candidate => candidate.id === payload);
          // Keyed by phase: a save the setup started for one phase shows nothing on the next one hovered.
          return phase ? <Fragment key={phase.id}>{phaseSetup(phase)}</Fragment> : null;
        }}
      </PhaseSetupHoverCard>
    ),
  };
}
