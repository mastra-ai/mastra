import { Workspace } from '@mastra/playground-ui/domains/workspace';
import type { WorkspaceCreateDirectoryHandler } from '@mastra/playground-ui/domains/workspace';
import { parentOf } from '@mastra/playground-ui/domains/workspace/path';
import { useWorkspaceListCache } from './use-workspace-list-cache';

export interface WorkspaceCreateDirectoryActionProps {
  onCreateDirectory: WorkspaceCreateDirectoryHandler;
  labeled?: boolean;
}

/** "New folder": creates the folder, then waits for its parent to be listed again before the dialog closes. */
export function WorkspaceCreateDirectoryAction({ onCreateDirectory, labeled }: WorkspaceCreateDirectoryActionProps) {
  const listCache = useWorkspaceListCache();
  return (
    <Workspace.CreateDirectory
      labeled={labeled}
      onCreateDirectory={async path => {
        await onCreateDirectory(path);
        await listCache.relist(parentOf(path));
      }}
    />
  );
}
