import type { InstalledBoardInfo, IntakeDryRunBody, IntakeTestBody, IntakeTestResponse } from '@mastra/client-js';

import { intakeTestBody } from '@mastra/react/hooks/factory';
import type { RuleRetestInfo } from '../index';
import { boardName, phaseName } from '../index';

type DraftBoards = NonNullable<IntakeDryRunBody['boards']>;

/** The test the rule was opened from, run against the unsaved rules; undefined when there is no item or no draft. */
export function retestBody(subject: string | undefined, boards: DraftBoards | undefined): IntakeTestBody | undefined {
  const item = subject?.trim();
  return item && boards ? { ...intakeTestBody(item), boards } : undefined;
}

function placed(result: IntakeTestResponse, boards: readonly InstalledBoardInfo[]): string {
  const placement = result.placement;
  if (!placement) return 'Not routed';
  const board = boards.find(candidate => candidate.id === placement.boardKey);
  if (!board) return placement.boardKey;
  return `${boardName(board)} › ${phaseName(board, placement.phase) ?? placement.phase}`;
}

/** Where the test's item goes under the unsaved rules, and where the saved ones put it; undefined before a retest. */
export function retestInfo(
  now: IntakeTestResponse | undefined,
  was: IntakeTestResponse | undefined,
  boards: readonly InstalledBoardInfo[],
): RuleRetestInfo | undefined {
  if (!now) return undefined;
  return { title: now.item.title, after: placed(now, boards), before: was ? placed(was, boards) : undefined };
}
