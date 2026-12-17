import {
  WorkspaceAddSkillList,
  WorkspaceAddSkillListSkeleton,
  useWorkspaceAddSkillContext,
} from '@mastra/playground-ui/domains/workspace';
import type { useSearchSkillsSh } from '@mastra/react/hooks/workspace';
import { PopularSkillsSh } from './popular-skills-sh';

export interface SkillsShSkillsProps {
  /** The skills.sh search the dialog's query runs. */
  search: ReturnType<typeof useSearchSkillsSh>;
}

/** The popular skills, or the skills matching the query once it searches skills.sh. */
export function SkillsShSkills({ search }: SkillsShSkillsProps) {
  const { searching } = useWorkspaceAddSkillContext();

  if (!searching) return <PopularSkillsSh />;
  if (search.isPending) return <WorkspaceAddSkillListSkeleton />;
  // A failed search, or one still waiting for the user to stop typing, finds nothing.
  return <WorkspaceAddSkillList skills={search.data?.skills ?? []} />;
}
