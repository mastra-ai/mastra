import { BoardStagesRoot } from './board-stages-root';
import { BoardStagesSkeleton } from './board-stages-skeleton';

/** The board's phases with their cards; `BoardStages.Skeleton` while the cards load. */
export const BoardStages = Object.assign(BoardStagesRoot, { Skeleton: BoardStagesSkeleton });
export type { BoardStageView, BoardStagesProps } from './board-stages-frame';
