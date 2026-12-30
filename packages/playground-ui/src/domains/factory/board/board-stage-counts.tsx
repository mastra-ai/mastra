import type { BoardStageView } from './board-stages-frame';
import { PhaseTaskCount } from './phase-heading';
import { Skeleton } from '@/ds/components/Skeleton';

/** What a phase's header counts once its cards loaded: its cards, and their share of the board's `totalTaskCount`. */
export function stageCounts(totalTaskCount: number) {
  return {
    count: (view: BoardStageView) => (
      <PhaseTaskCount count={view.taskCount} total={totalTaskCount} label={view.stage.label} />
    ),
    countLabel: (view: BoardStageView) => String(view.taskCount),
  };
}

/** What a phase's header shows in place of its counts while its cards load. */
export const SKELETON_STAGE_COUNTS = {
  count: () => <Skeleton className="h-4 w-6 shrink-0" />,
  countLabel: () => undefined,
};
