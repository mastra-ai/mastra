import { BoardCanvasError, BoardCanvasRoot, BoardCanvasSkeleton, BoardCanvasUnavailable } from './board-canvas-parts';

export type { BoardCanvasErrorProps, BoardCanvasProps, BoardLeaveRequest } from './board-canvas-parts';

export const BoardCanvas = Object.assign(BoardCanvasRoot, {
  Skeleton: BoardCanvasSkeleton,
  Unavailable: BoardCanvasUnavailable,
  Error: BoardCanvasError,
});
