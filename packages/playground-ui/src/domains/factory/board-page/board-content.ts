import { BoardContentError } from './board-content-error';
import { BoardContentRoot } from './board-content-root';
import { BoardContentSkeleton } from './board-content-skeleton';

/** Pick the part from the phases read: `BoardContent.Skeleton` while it loads, `BoardContent.Error` when it failed. */
export const BoardContent = Object.assign(BoardContentRoot, {
  Skeleton: BoardContentSkeleton,
  Error: BoardContentError,
});
export type {
  BoardChromeData,
  BoardContentActions,
  BoardContentData,
  BoardContentProps,
  BoardContentSkeletonProps,
  BoardHost,
  BoardIntakeSetup,
  BoardItemDecisions,
} from './board-content-types';
