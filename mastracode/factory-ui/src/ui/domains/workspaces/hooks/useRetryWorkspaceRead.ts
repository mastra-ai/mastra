import type { QueryClient } from '@tanstack/react-query';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { queryKeys } from '../../../../api/keys';

/** Refetch a session's file tree, file index and changes. */
export function invalidateWorkspaceReads(queryClient: QueryClient, workspacePath: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.workspaceTreeScope(workspacePath) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChanges(workspacePath) }),
  ]);
}

/** Read a session's files and changes again, without starting its sandbox. */
export function useRetryWorkspaceRead(workspacePath: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['retry-workspace-read', workspacePath],
    mutationFn: () => invalidateWorkspaceReads(queryClient, workspacePath),
  });
}
