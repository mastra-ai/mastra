import { BoardCanvasError, BoardCanvasRoot, BoardCanvasSkeleton, BoardCanvasUnavailable } from './board-canvas-root';

export type { BoardLeaveRequest, BoardCanvasProps, BoardCanvasErrorProps } from './board-canvas-root';

export const BoardCanvas = Object.assign(BoardCanvasRoot, {
  Skeleton: BoardCanvasSkeleton,
  Unavailable: BoardCanvasUnavailable,
  Error: BoardCanvasError,
});
