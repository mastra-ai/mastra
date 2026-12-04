import {
  BoardPhaseSetupPanelError,
  BoardPhaseSetupPanelRoot,
  BoardPhaseSetupPanelSkeleton,
} from './board-phase-setup-panel-root';

export type {
  BoardPhaseSetupPanelFrameProps,
  BoardPhaseSetupPanelProps,
  BoardPhaseSetupValues,
} from './board-phase-setup-panel-root';

/**
 * A board's `phaseSetup` slot, composed from values: pass it `@mastra/react`'s `usePhaseSetup(...).forPhase(phase)`
 * and the intake routes, or render `.Skeleton` while they load and `.Error` when they failed.
 */
export const BoardPhaseSetupPanel = Object.assign(BoardPhaseSetupPanelRoot, {
  Skeleton: BoardPhaseSetupPanelSkeleton,
  Error: BoardPhaseSetupPanelError,
});

export { BoardPhaseSetupPanelSkeleton };
