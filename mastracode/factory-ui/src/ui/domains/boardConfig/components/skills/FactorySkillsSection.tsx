import { useBoardCatalog } from '@mastra/react/hooks/factory';
import {
  boardName,
  FactorySettingsHostContext,
  installedPhaseName,
  orderedBoards,
  SkillsSection,
} from '@mastra/playground-ui/domains/factory';
import type { SettingsSkills, SettingsSkillUse } from '@mastra/playground-ui/domains/factory';
import { useMemo } from 'react';
import type { AnchorHTMLAttributes } from 'react';
import { Link } from 'react-router';

import type { InstalledBoardInfo } from '../../../../../api/types';
import { useFactorySkillsQuery } from '../../../../../hooks/useFactorySkills';
import { useSettingsLinkState } from '../../../settings/hooks/useSettingsOpen';
import { newSkillPath, skillPath } from '../../../settings/settingsSections';
import { boardConfigPath } from '../../boardConfigPaths';

/** The phases that run each skill, in board order. */
function skillUses(factoryId: string, boards: readonly InstalledBoardInfo[]): Map<string, SettingsSkillUse[]> {
  const uses = new Map<string, SettingsSkillUse[]>();
  for (const board of orderedBoards(boards)) {
    for (const phase of board.phases) {
      if (!phase.skill) continue;
      const use = {
        key: `${board.id}/${phase.id}`,
        board: boardName(board),
        phase: installedPhaseName(phase),
        href: boardConfigPath(factoryId, board.id, phase.id),
      };
      uses.set(phase.skill, [...(uses.get(phase.skill) ?? []), use]);
    }
  }
  return uses;
}

/** Skill and new-skill links carry the settings state so closing the skill returns to this page. */
function settingsLink(state: unknown) {
  return function SettingsLink({ href = '', ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
    return <Link to={href} state={state} {...props} />;
  };
}

/**
 * Every skill in the factory, each with the board phases that run it. Agents load any of them when they need it; a
 * phase runs the one picked for it on its board's canvas.
 */
export function FactorySkillsSection({ factoryId }: { factoryId: string }) {
  const skillsQuery = useFactorySkillsQuery(factoryId);
  const catalog = useBoardCatalog(factoryId);
  const linkState = useSettingsLinkState();
  // A stable component type, so a render mid-click doesn't remount the links.
  const LinkComponent = useMemo(() => settingsLink(linkState), [linkState]);
  const uses = catalog.data === undefined ? undefined : skillUses(factoryId, catalog.data);

  const skills: SettingsSkills = skillsQuery.isPending
    ? { status: 'pending' }
    : skillsQuery.isError
      ? { status: 'error', message: skillsQuery.error.message }
      : {
          status: 'success',
          skills: skillsQuery.data.skills.map(skill => ({
            skill,
            href: skillPath(factoryId, skill.name),
            uses: uses && (uses.get(skill.name) ?? []),
          })),
        };

  return (
    <FactorySettingsHostContext.Provider
      value={{
        skills: {
          skills,
          newSkillHref: skillsQuery.data?.canEdit ? newSkillPath(factoryId) : undefined,
          boardsFailed: catalog.isError,
          LinkComponent,
        },
      }}
    >
      <SkillsSection />
    </FactorySettingsHostContext.Provider>
  );
}
