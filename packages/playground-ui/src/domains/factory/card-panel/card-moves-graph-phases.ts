import type { InstalledBoardInfo, WorkItemStageEntry } from '@mastra/client-js';

import { movesGraph as layoutMovesGraph, phaseOf, phaseLabel, boardPhaseIconKind } from '../index';
import type { MovesGraphPhase } from '../index';

/**
 * The board's phases as the shared graph reads them, then any stage the card visited that the board no
 * longer has, in visit order, so it keeps its readable name and still sorts after the board's own.
 */
export function movesGraphPhases(
  history: readonly WorkItemStageEntry[],
  board: InstalledBoardInfo | undefined,
): MovesGraphPhase[] {
  const onBoard = new Set(board?.phases.map(phase => phase.id));
  const stages = [
    ...(board?.phases.map(phase => phase.id) ?? []),
    ...new Set(history.map(entry => entry.stage).filter(stage => !onBoard.has(stage))),
  ];
  return stages.map(stage => {
    const kind = phaseOf(board, stage)?.kind;
    return {
      id: stage,
      name: phaseLabel(board, stage),
      kind: boardPhaseIconKind(board, stage),
      working: kind === 'working',
      terminal: kind === 'terminal',
    };
  });
}

export function cardMovesGraph(
  history: readonly WorkItemStageEntry[],
  board: InstalledBoardInfo | undefined,
  now: number,
) {
  return layoutMovesGraph(history, movesGraphPhases(history, board), now);
}
