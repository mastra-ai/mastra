import { Workspace } from '@mastra/playground-ui/domains/workspace';
import type { WorkspaceImageSourceProps } from '@mastra/playground-ui/domains/workspace';
import { useWorkspaceFileContent } from '@mastra/react/hooks/workspace';
import { useWorkspaceId } from './workspace-id-context';

/** Loads an image a markdown file links inside the workspace. */
export function WorkspaceImageFile({ path, alt, ...props }: WorkspaceImageSourceProps) {
  const workspaceId = useWorkspaceId();
  const { data, isPending, isLoadingError } = useWorkspaceFileContent({ workspaceId, path });

  // Until the image is in, and if it can't be read, its alt text stands in for it.
  if (isPending || isLoadingError) return <Workspace.ImagePlaceholder alt={alt} />;
  return <Workspace.Image file={data} alt={alt} {...props} />;
}
