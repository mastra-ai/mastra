import type { SkillsShSkill } from '@mastra/react/hooks/workspace';
import { skillKey } from './skills-sh';
import { useWorkspaceAddSkillContext } from './workspace-add-skill-context';
import { SkillListFrame } from './workspace-add-skill-list-frame';
import { SkillListItem } from './workspace-add-skill-list-item';
import { EmptyState } from '@/ds/components/EmptyState';

export interface WorkspaceAddSkillListProps {
  /** The popular skills, or the skills matching the query, as the host has them. */
  skills: SkillsShSkill[];
}

/** The skills to pick from; says so when there are none. */
export function WorkspaceAddSkillList({ skills }: WorkspaceAddSkillListProps) {
  const { searching } = useWorkspaceAddSkillContext();

  if (skills.length === 0) {
    return (
      <SkillListFrame fill>
        <EmptyState className="flex-1" titleSlot={searching ? 'No skills found' : 'No skills available'} />
      </SkillListFrame>
    );
  }

  return (
    <SkillListFrame>
      <div className="space-y-1 p-2">
        {skills.map(skill => (
          <SkillListItem key={skillKey(skill)} skill={skill} />
        ))}
      </div>
    </SkillListFrame>
  );
}
