import { BoardColumnTaskBadge } from './board-column';
import type { BoardStageView } from './board-stages-frame';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';

/** What a phase's header counts once its cards loaded: its cards, and their share of the board's `totalTaskCount`. */
export function stageCounts(totalTaskCount: number) {
  return {
    badge: (view: BoardStageView) =>
      totalTaskCount > 0 && (
        <BoardColumnTaskBadge count={view.taskCount} total={totalTaskCount} label={view.stage.label} />
      ),
    count: (view: BoardStageView) => (
      <Txt as="span" variant="meta" tone="muted" className="tabular-nums">
        {view.taskCount}
      </Txt>
    ),
    countLabel: (view: BoardStageView) => String(view.taskCount),
  };
}

/** What a phase's header shows in place of its counts while its cards load. */
export const SKELETON_STAGE_COUNTS = {
  badge: () => <Skeleton className="h-6 w-12 shrink-0 rounded-full" />,
  count: () => <Skeleton className="h-4 w-5 rounded-sm" />,
  countLabel: () => undefined,
};
