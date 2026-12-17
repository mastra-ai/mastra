import type { InstalledBoardInfo } from '@mastra/client-js';

import { orderedBoards } from '../board/ordered-boards';
import { installedPhaseName } from '../card/board-stages';
import { boardName } from '../rules/rule-targets';
import type { SettingsSkillUse } from './skills-section';

/** The phases that run each skill, in board order. The host builds each phase's link. */
export function skillUses(
  boards: readonly InstalledBoardInfo[],
  phaseHref: (boardId: string, phaseId: string) => string,
): Map<string, SettingsSkillUse[]> {
  const uses = new Map<string, SettingsSkillUse[]>();
  for (const board of orderedBoards(boards)) {
    for (const phase of board.phases) {
      if (!phase.skill) continue;
      const use = {
        key: `${board.id}/${phase.id}`,
        board: boardName(board),
        phase: installedPhaseName(phase),
        href: phaseHref(board.id, phase.id),
      };
      uses.set(phase.skill, [...(uses.get(phase.skill) ?? []), use]);
    }
  }
  return uses;
}
