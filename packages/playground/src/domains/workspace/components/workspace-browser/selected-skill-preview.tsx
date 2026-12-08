import {
  WorkspaceAddSkillPreviewUnavailable,
  useWorkspaceAddSkillContext,
} from '@mastra/playground-ui/domains/workspace';
import { parseSkillSource } from '@mastra/react/hooks/workspace';
import { SkillsShPreview } from './skills-sh-preview';

/** Previews the picked skill, when its source names a repository to read it from. */
export function SelectedSkillPreview() {
  const { selectedSkill } = useWorkspaceAddSkillContext();
  const repository = selectedSkill ? parseSkillSource(selectedSkill.topSource, selectedSkill.name) : null;

  if (!selectedSkill || !repository) return <WorkspaceAddSkillPreviewUnavailable />;
  return <SkillsShPreview owner={repository.owner} repo={repository.repo} skillName={selectedSkill.name} />;
}
