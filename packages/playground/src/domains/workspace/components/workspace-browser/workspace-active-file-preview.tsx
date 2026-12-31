import { Workspace } from '@mastra/playground-ui/domains/workspace';
import { useWorkspaceFileContent } from '@mastra/react/hooks/workspace';
import { useWorkspaceId } from './workspace-id-context';
import { WorkspaceImageFile } from './workspace-image-file';

/** Reads the open file and previews it. */
export function WorkspaceActiveFilePreview({ path }: { path: string }) {
  const workspaceId = useWorkspaceId();
  const { data, isPending, isLoadingError, error } = useWorkspaceFileContent({ workspaceId, path });

  if (isPending) return <Workspace.FileSkeleton />;
  if (isLoadingError) return <Workspace.FileError error={error} />;
  return (
    <Workspace.FilePreview
      file={{ path, content: data.content, mimeType: data.mimeType }}
      workspaceImage={WorkspaceImageFile}
    />
  );
}
