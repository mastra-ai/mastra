import type { InstalledBoardInfo, WorkItem } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { boardOf } from '../index';
import { PhasesPanel } from '../session/phases-panel';
import { CardPanelMovesGraph } from './card-moves-graph';
import { movesGraphPhases } from './card-moves-graph-phases';
import { toMinute } from './stage-stays';
import { useClock } from '@/hooks/use-clock';

/** Whether the card left the phase it was filed in, so there are phases to tell apart. */
export function cardMoved(item: WorkItem): boolean {
  return item.stageHistory.some(entry => entry.exitedAt);
}

/** The session panel's Phases card: the phases `item` went through. Nothing until it moved. */
export function CardPhasesPanel({
  item,
  boards,
  boardsError,
}: {
  item: WorkItem;
  boards: readonly InstalledBoardInfo[] | undefined;
  /** Drawn in place of the graph when the host couldn't read the boards: `<CardPanelBoardsError />`. */
  boardsError?: ReactNode;
}) {
  const now = useClock(toMinute);
  if (!cardMoved(item)) return null;
  const board = boardOf(boards, item);
  return (
    <PhasesPanel history={item.stageHistory} phases={movesGraphPhases(item.stageHistory, board)} now={now}>
      {boardsError ?? <CardPanelMovesGraph history={item.stageHistory} board={board} now={now} />}
    </PhasesPanel>
  );
}
