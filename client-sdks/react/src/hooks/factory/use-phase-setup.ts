import type {
  BoardCatalogResponse,
  FactoryRequestError,
  InstalledBoardInfo,
  InstalledPhaseInfo,
  IntakeRouteListResponse,
} from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';

import { useBoardAgents, useBoardCatalog, useBoardModelPacks, useIntakeRoutesQuery } from './use-boards';
import { useCanEditBoard, useEditBoardMutation } from './use-edit-board';

const NO_BOARDS: readonly InstalledBoardInfo[] = [];
const NOTHING_ASKED: ReadonlyMap<string, boolean> = new Map();

/** Whether a phase starts on its own, and a switch that saves the board at once. */
export interface PhaseAutoStart {
  /** The value being saved, else the saved one. */
  autoStart: boolean;
  autoStartWhen: InstalledPhaseInfo['autoStartWhen'];
  /** Saves the board with the phase switched; absent for someone who can't edit the board. */
  setAutoStart?: (on: boolean) => Promise<unknown>;
}

/** What a phase's setup card shows: playground-ui's `BoardPhaseSetupValues`. */
export interface PhaseSetupValues {
  /** The project's boards, naming where each intake rule files cards. */
  boards: readonly InstalledBoardInfo[];
  agents?: BoardCatalogResponse['agents'];
  modelPacks?: Pick<BoardCatalogResponse, 'modelPacks' | 'defaultModelPackId'>;
  autoStart: PhaseAutoStart;
}

export interface PhaseSetupReads {
  /** The project's intake routes: a host shows the rules' skeleton while they load and their error when they failed. */
  intakeRoutes: UseQueryResult<IntakeRouteListResponse, FactoryRequestError>;
  /** What `phase`'s setup card shows. */
  forPhase: (phase: Pick<InstalledPhaseInfo, 'id' | 'autoStart' | 'autoStartWhen'>) => PhaseSetupValues;
}

/**
 * Reads and saves what a board's phase setup cards show: pass `forPhase(phase)` to playground-ui's
 * `BoardPhaseSetupPanel`. Switching a phase's start saves the board at once (`useEditBoardMutation`).
 */
export function usePhaseSetup(factoryProjectId: string, boardKey: string): PhaseSetupReads {
  const intakeRoutes = useIntakeRoutesQuery(factoryProjectId);
  const boards = useBoardCatalog(factoryProjectId).data ?? NO_BOARDS;
  const agents = useBoardAgents(factoryProjectId).data;
  const modelPacks = useBoardModelPacks(factoryProjectId).data;
  const canEdit = useCanEditBoard(factoryProjectId, boardKey);
  const edit = useEditBoardMutation(factoryProjectId, boardKey);
  // What each phase was switched to, until its save settles: another phase's save leaves it shown.
  const [asked, setAsked] = useState<ReadonlyMap<string, boolean>>(NOTHING_ASKED);

  const switchAutoStart = (phaseId: string, on: boolean) => {
    setAsked(current => new Map(current).set(phaseId, on));
    const saved = edit.mutateAsync({ phase: { id: phaseId, autoStart: on } });
    return saved.finally(() =>
      setAsked(current => {
        // A later switch of the same phase owns its marker now.
        if (current.get(phaseId) !== on) return current;
        const next = new Map(current);
        next.delete(phaseId);
        return next;
      }),
    );
  };

  return {
    intakeRoutes,
    forPhase: phase => {
      return {
        boards,
        agents,
        modelPacks,
        autoStart: {
          autoStart: asked.get(phase.id) ?? phase.autoStart ?? false,
          autoStartWhen: phase.autoStartWhen,
          setAutoStart: canEdit ? on => switchAutoStart(phase.id, on) : undefined,
        },
      };
    },
  };
}
