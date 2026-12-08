import { Workspace, useWorkspaceContext } from '@mastra/playground-ui/domains/workspace';
import { useWorkspaceSearch } from '@mastra/react/hooks/workspace';
import { useWorkspaceId } from './workspace-id-context';

export interface WorkspaceSearchHitsProps {
  files: boolean;
  skills: boolean;
}

/** Searches the workspace's files and skills for the typed query. */
export function WorkspaceSearchHits({ files, skills }: WorkspaceSearchHitsProps) {
  const workspaceId = useWorkspaceId();
  const { query } = useWorkspaceContext();
  const { data, isPending, isLoadingError, error } = useWorkspaceSearch({ workspaceId, query, files, skills });

  if (isPending) return <Workspace.SearchResultsSkeleton />;
  if (isLoadingError) return <Workspace.SearchError error={error} />;
  if (data.length === 0) return <Workspace.SearchEmpty />;
  return <Workspace.SearchResults hits={data} />;
}
