import { BoardColumnTaskBadge } from './board-column';
import { BoardStagesFrame } from './board-stages-frame';
import type { BoardStagesProps } from './board-stages-frame';
import { Txt } from '@/ds/components/Txt';

/** The board's phases, as columns or as list groups, each with its cards. */
export function BoardStagesRoot({ totalTaskCount, ...props }: BoardStagesProps) {
  return (
    <BoardStagesFrame
      {...props}
      badge={view =>
        totalTaskCount > 0 && (
          <BoardColumnTaskBadge count={view.taskCount} total={totalTaskCount} label={view.stage.label} />
        )
      }
      count={view => (
        <Txt as="span" variant="meta" tone="muted" className="tabular-nums">
          {view.taskCount}
        </Txt>
      )}
      countLabel={view => String(view.taskCount)}
    />
  );
}
