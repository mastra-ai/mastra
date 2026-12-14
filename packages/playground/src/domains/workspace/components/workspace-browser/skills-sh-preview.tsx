import {
  WorkspaceAddSkillPreview,
  WorkspaceAddSkillPreviewSkeleton,
  WorkspaceAddSkillPreviewUnavailable,
} from '@mastra/playground-ui/domains/workspace';
import { useSkillPreview } from '@mastra/react/hooks/workspace';
import { useWorkspaceId } from './workspace-id-context';

export interface SkillsShPreviewProps {
  owner: string;
  repo: string;
  skillName: string;
}

/** Reads a skill's SKILL.md from its GitHub repository. */
export function SkillsShPreview({ owner, repo, skillName }: SkillsShPreviewProps) {
  const workspaceId = useWorkspaceId();
  const { data, isPending } = useSkillPreview({ workspaceId, owner, repo, skillPath: skillName });

  if (isPending) return <WorkspaceAddSkillPreviewSkeleton />;
  // A SKILL.md that can't be read, or is blank, previews nothing.
  if (!data) return <WorkspaceAddSkillPreviewUnavailable />;
  return <WorkspaceAddSkillPreview content={data} />;
}
