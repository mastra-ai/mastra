import { WorkspaceAddSkillList, WorkspaceAddSkillListSkeleton } from '@mastra/playground-ui/domains/workspace';
import { usePopularSkillsSh } from '@mastra/react/hooks/workspace';
import { useWorkspaceId } from './workspace-id-context';

/** The most installed skills on skills.sh. */
export function PopularSkillsSh() {
  const workspaceId = useWorkspaceId();
  const { data, isPending } = usePopularSkillsSh({ workspaceId });

  if (isPending) return <WorkspaceAddSkillListSkeleton />;
  // Without the registry there is nothing to offer.
  return <WorkspaceAddSkillList skills={data?.skills ?? []} />;
}
