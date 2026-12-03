import type {
  BoardCatalogResponse,
  FactoryRequestError,
  InstalledBoardInfo,
  InstalledPhaseInfo,
  IntakeRouteListResponse,
} from '@mastra/client-js';
import { useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import {
  storedBoardQueryOptions,
  useBoardAgents,
  useBoardCatalog,
  useBoardModelPacks,
  useIntakeRoutesQuery,
  useSaveBoardMutation,
} from './use-boards';

const NO_BOARDS: readonly InstalledBoardInfo[] = [];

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
 * `BoardPhaseSetupPanel`. Switching a phase's start saves the board at once, against the stored board read
 * when the switch is first used; when someone saved it first, the save fails and the next one reads it again.
 */
export function usePhaseSetup(factoryProjectId: string, boardKey: string): PhaseSetupReads {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  const intakeRoutes = useIntakeRoutesQuery(factoryProjectId);
  const boards = useBoardCatalog(factoryProjectId).data ?? NO_BOARDS;
  const agents = useBoardAgents(factoryProjectId).data;
  const modelPacks = useBoardModelPacks(factoryProjectId).data;
  const save = useSaveBoardMutation(factoryProjectId, boardKey);
  // Whether the caller may edit the project's boards, read off the intake routes the cards list anyway.
  const canEdit = factory && intakeRoutes.data?.canEdit;

  const switchAutoStart = async (phaseId: string, on: boolean) => {
    // Read here, not on mount: only someone switching a phase needs the stored board and its revision.
    const stored = await queryClient.fetchQuery(storedBoardQueryOptions(factory, boardKey));
    if (!stored.canEdit || !stored.board.editable) throw new Error(`${stored.board.name} can't be edited`);
    const { board } = stored;
    return save.mutateAsync(
      {
        name: board.name,
        description: board.description,
        phases: board.phases.map(candidate =>
          candidate.key === phaseId
            ? { ...candidate, autoStart: on, autoStartWhen: on ? candidate.autoStartWhen : null }
            : candidate,
        ),
        expectedRevision: board.revision ?? 0,
      },
      {
        onError: error => {
          if (error.code === 'revision_mismatch') {
            void queryClient.invalidateQueries({
              queryKey: factoryKeys.board(factoryProjectId, boardKey),
              exact: true,
            });
          }
        },
      },
    );
  };

  return {
    intakeRoutes,
    forPhase: phase => {
      const asked = save.isPending ? save.variables.phases.find(candidate => candidate.key === phase.id) : undefined;
      return {
        boards,
        agents,
        modelPacks,
        autoStart: {
          autoStart: (asked ?? phase).autoStart ?? false,
          autoStartWhen: phase.autoStartWhen,
          setAutoStart: canEdit ? on => switchAutoStart(phase.id, on) : undefined,
        },
      };
    },
  };
}
