import type {
  BoardCatalogResponse,
  FactoryRequestError,
  InstalledBoardInfo,
  InstalledPhaseInfo,
  IntakeRouteListResponse,
} from '@mastra/client-js';
import { useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useRef, useState } from 'react';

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
  // What each phase was switched to, until its save settles: another phase's save leaves it shown.
  const [asked, setAsked] = useState<ReadonlyMap<string, boolean>>(NOTHING_ASKED);
  // One save at a time, each against the board the one before stored, so two switches never race.
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  // The project lets the caller edit boards (read off the intake routes the cards list anyway), and the catalog
  // lists this board as editable: the retired Review board is read-only, and a board not listed offers nothing.
  // Servers older than `editable` leave it out, and every board they serve can be edited.
  const listed = boards.find(board => board.id === boardKey);
  const canEdit =
    factory !== undefined && intakeRoutes.data?.canEdit === true && listed !== undefined && listed.editable !== false;

  const saveAutoStart = async (phaseId: string, on: boolean) => {
    // Read here, not on mount: only someone switching a phase needs the stored board and its revision.
    const { board, canEdit: mayEdit } = await queryClient.fetchQuery(storedBoardQueryOptions(factory, boardKey));
    // A queued save goes out later: the board or the caller's rights may have changed since the switch showed.
    if (!board.editable || mayEdit === false) throw new Error(`${board.name} can't be edited`);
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
  const switchAutoStart = (phaseId: string, on: boolean) => {
    setAsked(current => new Map(current).set(phaseId, on));
    const saved = saves.current.then(() => saveAutoStart(phaseId, on));
    saves.current = saved.catch(() => {});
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
