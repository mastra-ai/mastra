import type { SkillsShSkill } from '@mastra/react/hooks/workspace';
import { createContext, useContext } from 'react';

/** What the Add skill dialog shows: the picked skill and whether the query searches skills.sh. */
export interface WorkspaceAddSkillContextValue {
  /** The skill the user picked to preview and install. */
  selectedSkill?: SkillsShSkill;
  selectSkill: (skill: SkillsShSkill) => void;
  /** The query is long enough to search skills.sh; the popular skills show otherwise. */
  searching: boolean;
  /** Whether the workspace already has this skill. */
  isInstalled: (skill: SkillsShSkill) => boolean;
}

export const WorkspaceAddSkillContext = createContext<WorkspaceAddSkillContextValue | undefined>(undefined);

export function useWorkspaceAddSkillContext() {
  const context = useContext(WorkspaceAddSkillContext);
  if (!context) throw new Error('Add skill parts must be rendered inside <WorkspaceAddSkill>');
  return context;
}
