import type { InstalledPhaseInfo, StoredBoardResponse } from '@mastra/client-js';

import { useBoardQuery, useSaveBoardMutation } from './use-boards';

export interface PhaseAutoStart {
  /** Whether the phase starts on its own: the value being saved, else the saved one. */
  autoStart: boolean;
  autoStartWhen: InstalledPhaseInfo['autoStartWhen'] | StoredBoardResponse['board']['phases'][number]['autoStartWhen'];
  /** Saves the board with the phase switched; absent for someone who can't edit the board. */
  setAutoStart?: (on: boolean) => Promise<unknown>;
}

/**
 * Whether a board's phase starts on its own, and a switch that saves the board at once. When someone
 * saved the board first, it reloads, so trying again saves against their version.
 */
export function usePhaseAutoStart(
  factoryProjectId: string,
  boardKey: string,
  phase: Pick<InstalledPhaseInfo, 'id' | 'autoStart' | 'autoStartWhen'>,
): PhaseAutoStart {
  const stored = useBoardQuery(factoryProjectId, boardKey);
  const save = useSaveBoardMutation(factoryProjectId, boardKey);
  const board = stored.data?.board;
  const editable = board && stored.data?.canEdit && board.editable;
  const asked = save.isPending ? save.variables.phases.find(candidate => candidate.key === phase.id) : undefined;
  const saved = board?.phases.find(candidate => candidate.key === phase.id);
  return {
    autoStart: (asked ?? saved ?? phase).autoStart ?? false,
    autoStartWhen: (saved ?? phase).autoStartWhen,
    setAutoStart: editable
      ? on =>
          save.mutateAsync(
            {
              name: board.name,
              description: board.description,
              phases: board.phases.map(candidate =>
                candidate.key === phase.id
                  ? { ...candidate, autoStart: on, autoStartWhen: on ? candidate.autoStartWhen : null }
                  : candidate,
              ),
              expectedRevision: board.revision ?? 0,
            },
            {
              onError: error => {
                if (error.code === 'revision_mismatch') void stored.refetch();
              },
            },
          )
      : undefined,
  };
}
