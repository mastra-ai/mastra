import type { ReactNode } from 'react';
import { BoardContentError } from './board-content-error';
import { BoardContentRoot } from './board-content-root';
import type { BoardContentSkeletonProps } from './board-content-types';

// The same component as the board: its toolbar and phases stay mounted when the cards land.
export const BoardContentSkeleton: (props: BoardContentSkeletonProps) => ReactNode = BoardContentRoot;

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
