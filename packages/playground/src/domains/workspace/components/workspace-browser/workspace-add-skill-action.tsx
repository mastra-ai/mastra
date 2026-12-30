import { WorkspaceAddSkill, searchesSkillsSh } from '@mastra/playground-ui/domains/workspace';
import type { WorkspaceAddSkillOptions } from '@mastra/playground-ui/domains/workspace';
import { usePopularSkillsSh, useSearchSkillsSh } from '@mastra/react/hooks/workspace';
import { useDebouncedCallback } from 'use-debounce';
import { SelectedSkillPreview } from './selected-skill-preview';
import { SkillsShSkills } from './skills-sh-skills';
import { useWorkspaceId } from './workspace-id-context';

export interface WorkspaceAddSkillActionProps extends WorkspaceAddSkillOptions {
  labeled?: boolean;
}

/** "Add skill", backed by skills.sh: popular skills, search as the user types, and SKILL.md previews. */
export function WorkspaceAddSkillAction(props: WorkspaceAddSkillActionProps) {
  const workspaceId = useWorkspaceId();
  // Loads the popular skills with the browser, so the dialog opens on them.
  usePopularSkillsSh({ workspaceId });
  const search = useSearchSkillsSh({ workspaceId });
  const searchSkillsSh = useDebouncedCallback((query: string) => {
    if (searchesSkillsSh(query)) search.mutate(query);
  }, 300);

  return (
    <WorkspaceAddSkill
      {...props}
      onQueryChange={searchSkillsSh}
      skills={<SkillsShSkills search={search} />}
      preview={<SelectedSkillPreview />}
    />
  );
}
