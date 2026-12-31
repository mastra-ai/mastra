import type { IntakeRouteInfo } from '@mastra/client-js';
import { boardFlow } from '../rules/board-flow';

const NO_ARRIVALS: ReadonlyMap<string, IntakeRouteInfo[]> = new Map();

/** The live rules moving cards into each of a board's phases, from the project's intake routes. */
export function phaseArrivals(
  routes: readonly IntakeRouteInfo[],
  board: { id: string; initialPhase: string },
): ReadonlyMap<string, IntakeRouteInfo[]> {
  if (routes.length === 0) return NO_ARRIVALS;
  return boardFlow(routes, { key: board.id, initialPhase: board.initialPhase }).into;
}
