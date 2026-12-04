import type { IntakeDryRunResponse, IntakeOrderResponse, IntakeRouteListResponse } from '@mastra/client-js';

import { intakeOrderStatusLines } from '..';
import { ARRIVAL_EVENTS } from './arrival-events';
import { orderLines } from './order-lines';

/**
 * How the routing page's intake order column stood once loaded, so its skeleton takes the same place: the notices
 * above the order (lines each), and each order card's rows with the open board's card marked.
 */
export interface RoutingPageShape {
  notices: number[];
  cards: number[];
  current: number;
}

/** The shape the loaded page draws for `boardId`, as `RoutingPage` lays it out with nothing unsaved. */
export function routingPageShape(
  {
    order,
    rules,
    dryRun,
  }: { order: IntakeOrderResponse; rules: IntakeRouteListResponse | undefined; dryRun?: IntakeDryRunResponse },
  boardId: string,
): RoutingPageShape {
  const boardKeys = order.boards.map(board => board.boardKey);
  const { lines } = orderLines({ rules: rules?.intakeRoutes, dryRun, skipped: undefined, boardKeys });
  const status = intakeOrderStatusLines(order, false).length;
  const notices = [...(status > 0 ? [status] : []), ...(boardKeys.includes(boardId) ? [] : [1])];
  const cards = boardKeys.map(boardKey => {
    const boardLines = lines?.get(boardKey);
    const rows = boardLines
      ? ARRIVAL_EVENTS.reduce(
          (sum, event) => sum + Math.max(1, boardLines.filter(line => line.event === event).length),
          0,
        )
      : 0;
    if (boardKey !== boardId) return rows;
    const stats = dryRun?.boards.some(board => board.boardKey === boardKey) ? 1 : 0;
    const addRule = rules?.canEdit ? 1 : 0;
    return rows + stats + addRule;
  });
  return { notices, cards, current: boardKeys.indexOf(boardId) };
}

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

/** A stored shape, checked: `undefined` unless it has every field in range. */
export function parseRoutingPageShape(stored: unknown): RoutingPageShape | undefined {
  if (typeof stored !== 'object' || stored === null) return undefined;
  const { notices, cards, current } = stored as Partial<RoutingPageShape>;
  if (!Array.isArray(notices) || !notices.every(isCount) || notices.length > 4) return undefined;
  if (!Array.isArray(cards) || !cards.every(isCount) || cards.length > 20) return undefined;
  if (typeof current !== 'number' || !Number.isInteger(current) || current < -1 || current >= cards.length) {
    return undefined;
  }
  return { notices, cards, current };
}
