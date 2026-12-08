import { Workspace, useWorkspaceContext } from '@mastra/playground-ui/domains/workspace';
import type {
  WorkspaceCreateDirectoryHandler,
  WorkspaceDeleteHandler,
  WorkspaceFolderListing,
  WorkspaceTreeCreateDirectoryHandler,
} from '@mastra/playground-ui/domains/workspace';
import { ROOT_PATH, parentOf } from '@mastra/playground-ui/domains/workspace/path';
import { useWorkspaceDirectories, useWorkspaceDirectory } from '@mastra/react/hooks/workspace';
import { useWorkspaceListCache } from './use-workspace-list-cache';
import { useWorkspaceId } from './workspace-id-context';

type DirectoryResult = ReturnType<typeof useWorkspaceDirectories>[number];

/** What the tree shows of an open folder: a failed refetch keeps its last listing. */
const toListing = (result: DirectoryResult | undefined): WorkspaceFolderListing => {
  if (!result || result.isPending) return { status: 'pending' };
  if (result.isLoadingError) return { status: 'error', error: result.error };
  return { status: 'loaded', entries: result.data };
};

export interface WorkspaceFileTreeProps {
  onDelete?: WorkspaceDeleteHandler;
  onCreateDirectory?: WorkspaceCreateDirectoryHandler;
}

/** Lists the workspace root and every open folder, and follows deletes and new folders in the listings. */
export function WorkspaceFileTree({ onDelete, onCreateDirectory }: WorkspaceFileTreeProps) {
  const workspaceId = useWorkspaceId();
  const { expandedFolders, forgetEntry } = useWorkspaceContext();
  const root = useWorkspaceDirectory({ workspaceId, path: ROOT_PATH });
  const folders = useWorkspaceDirectories({ workspaceId, paths: expandedFolders });
  const listCache = useWorkspaceListCache();

  if (root.isPending) return <Workspace.TreeSkeleton />;
  if (root.isLoadingError) return <Workspace.TreeError error={root.error} />;

  const listings = new Map(expandedFolders.map((path, index) => [path, toListing(folders[index])]));

  const deleteEntry: WorkspaceDeleteHandler | undefined = onDelete
    ? async entry => {
        await onDelete(entry);
        // Close it before dropping its listing, so the tree doesn't list it again.
        forgetEntry(entry);
        listCache.forget(entry.path);
        await listCache.relist(parentOf(entry.path));
      }
    : undefined;

  const createDirectory: WorkspaceTreeCreateDirectoryHandler | undefined = onCreateDirectory
    ? async (path, parent) => {
        await onCreateDirectory(path);
        // The field closes at once; the new folder shows when the folder it was typed in is listed again.
        void listCache.relist(parent);
      }
    : undefined;

  return (
    <Workspace.Tree root={root.data} listings={listings} onDelete={deleteEntry} onCreateDirectory={createDirectory} />
  );
}
