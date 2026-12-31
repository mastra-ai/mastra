import { hashKey, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { factoryWebKeys } from './web-keys';

/** After a run: the changes, the open files and the listed folders may all differ. */
export function refreshWorkspaceAfterRun(queryClient: QueryClient, workspacePath: string): void {
  void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspaceChanges(workspacePath) });
  void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspaceFileScope(workspacePath) });
  void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspaceTreeScope(workspacePath) });
}

/**
 * After a tool that can change files finishes: mark the viewer's folders, open file and diffs stale,
 * so what's on screen refetches. The file index lists every path in one read and the overview's
 * changes run git in every checkout, so those only go stale, even on screen, and are read again when
 * the viewer next reaches for them.
 */
export function refreshWorkspaceFiles(queryClient: QueryClient, workspacePath: string): void {
  const fileIndex = hashKey(factoryWebKeys.workspaceFileIndex(workspacePath));
  void queryClient.invalidateQueries({
    queryKey: factoryWebKeys.workspaceTreeScope(workspacePath),
    predicate: query => query.queryHash !== fileIndex,
  });
  void queryClient.invalidateQueries({
    queryKey: factoryWebKeys.workspaceFileIndex(workspacePath),
    refetchType: 'none',
  });
  void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspaceFileScope(workspacePath) });
  void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspacePatchesScope(workspacePath) });
  void queryClient.invalidateQueries({
    queryKey: factoryWebKeys.workspaceChanges(workspacePath),
    exact: true,
    refetchType: 'none',
  });
}

/** Refreshes a workspace's cached reads after the session changes it. */
export interface WorkspaceRefresh {
  onWorkspaceRunCompleted(workspacePath: string): void;
  onWorkspaceFilesChanged(workspacePath: string): void;
}

/** The session host's workspace refresh callbacks, over this app's query cache. */
export function useWorkspaceRefresh(): WorkspaceRefresh {
  const queryClient = useQueryClient();
  return useMemo(
    () => ({
      onWorkspaceRunCompleted: (workspacePath: string) => refreshWorkspaceAfterRun(queryClient, workspacePath),
      onWorkspaceFilesChanged: (workspacePath: string) => refreshWorkspaceFiles(queryClient, workspacePath),
    }),
    [queryClient],
  );
}
