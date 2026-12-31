import type { IntakeDryRunResponse, IntakeRouteInfo, IntakeSkippedResponse } from '@mastra/client-js';

import { isOpenedLane, boardRulesOf, ruleLines } from '../index';
import type { RuleEvent, RuleLine } from '../index';

/**
 * Each board's rules on the arrival triggers, with what they filed in the last 30 days, and those counts summed per
 * trigger. `lines` is undefined without the rules, `filedByEvent` without the dry run.
 */
export function orderLines({
  rules,
  dryRun,
  skipped,
  boardKeys,
}: {
  rules: readonly IntakeRouteInfo[] | undefined;
  dryRun: IntakeDryRunResponse | undefined;
  skipped: IntakeSkippedResponse | undefined;
  boardKeys: readonly string[];
}) {
  const filed = dryRun && new Map(dryRun.boards.flatMap(board => board.rules.map(rule => [rule.routeId, rule.filed])));
  const skips = new Map((skipped?.skipped ?? []).map(entry => [entry.routeId, entry]));
  const lines =
    rules &&
    new Map(
      boardKeys.map(boardKey => [
        boardKey,
        ruleLines(boardRulesOf(rules, boardKey), { filed, skips }).filter(line => isOpenedLane(line.event)),
      ]),
    );

  return { lines, filedByEvent: filed && filedPerEvent(lines?.values() ?? []) };
}

function filedPerEvent(boards: Iterable<readonly RuleLine[]>): Map<RuleEvent, number> {
  const counts = new Map<RuleEvent, number>();
  for (const lines of boards) {
    for (const line of lines) counts.set(line.event, (counts.get(line.event) ?? 0) + (line.filed ?? 0));
  }
  return counts;
}
