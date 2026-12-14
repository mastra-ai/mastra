import { useQueryClient } from '@tanstack/react-query';
import { useWorkspaceId } from './workspace-id-context';

const listKey = (workspaceId: string, path: string) => ['workspace', workspaceId, 'fs', 'list', path];

/** The cached folder listings of the browsed workspace, to follow what the user changed. */
export function useWorkspaceListCache() {
  const workspaceId = useWorkspaceId();
  const queryClient = useQueryClient();
  return {
    /** Lists a folder again; resolves once the new listing is in. */
    relist: (path: string) => queryClient.invalidateQueries({ queryKey: listKey(workspaceId, path) }),
    /** Drops the listing of a deleted folder. Close the folder first, or the tree lists it again. */
    forget: (path: string) => queryClient.removeQueries({ queryKey: listKey(workspaceId, path) }),
  };
}
