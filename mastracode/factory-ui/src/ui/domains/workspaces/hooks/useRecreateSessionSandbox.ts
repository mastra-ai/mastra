import { toast } from '@mastra/playground-ui/components/Toaster';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { useApiConfig } from '../../../../api/config';
import { queryKeys } from '../../../../api/keys';
import { invalidateSessionQueries } from '../../../../hooks/useWorkspaces';
import { recreateSessionSandbox, restartSessionSandbox } from '../services/user-sessions';

export interface RecreateSandboxTarget {
  sessionId: string;
  factoryId: string | undefined;
  workspacePath: string;
}

export function useRecreateSessionSandbox(
  { sessionId, factoryId, workspacePath }: RecreateSandboxTarget,
  { onSuccess }: { onSuccess?: () => void } = {},
) {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['recreate-session-sandbox', sessionId],
    // `recreate: false` reboots in place; the server recreates a sandbox that was already gone.
    mutationFn: async ({ recreate }: { recreate: boolean }) =>
      recreate ? recreateSessionSandbox(baseUrl, sessionId) : restartSessionSandbox(baseUrl, sessionId),
    onSuccess: result => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChanges(workspacePath) });
      // A recreate replaced every file; a restart keeps them, but a fresh read costs little.
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceTreeScope(workspacePath) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceFileScope(workspacePath) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.userSession(sessionId) });
      void invalidateSessionQueries(queryClient, factoryId);
      toast(
        result.recreated
          ? 'Sandbox recreated. Send a message to continue.'
          : 'Sandbox restarted. Your files are kept; start any servers you need again.',
      );
      onSuccess?.();
    },
  });
}
