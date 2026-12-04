import type { BoardLeaveRequest } from './board-canvas';

/**
 * The leave dialog's request from a router's navigation blocker, held while it is `blocked`. Takes the blocker's shape
 * rather than a router's type, so each host passes its own router's blocker.
 */
export function boardLeaveRequest(blocker: {
  state: string;
  reset?: () => void;
  proceed?: () => void;
}): BoardLeaveRequest | undefined {
  const { state, reset, proceed } = blocker;
  return state === 'blocked' && reset && proceed ? { onStay: reset, onLeave: proceed } : undefined;
}
