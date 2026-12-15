import { stageCounts } from './board-stage-counts';
import { BoardStagesFrame } from './board-stages-frame';
import type { BoardStagesProps } from './board-stages-frame';

/** The board's phases, as columns or as list groups, each with its cards. */
export function BoardStagesRoot({ totalTaskCount, ...props }: BoardStagesProps) {
  return <BoardStagesFrame {...props} {...stageCounts(totalTaskCount)} />;
}
