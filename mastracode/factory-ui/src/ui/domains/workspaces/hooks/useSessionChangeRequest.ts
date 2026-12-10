import { toast } from '@mastra/playground-ui/components/Toaster';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useApiConfig } from '../../../../api/config';
import { queryKeys } from '../../../../api/keys';
import { invalidateSessionQueries } from '../../../../hooks/useWorkspaces';
import { getSessionChangeRequest, rebaseSessionChangeRequest } from '../services/user-sessions';
import type { RebasedSessionChangeRequest } from '../services/user-sessions';

/** How often an open panel asks the code host again: a change request falls behind without the session doing anything. */
export const CHANGE_REQUEST_REFRESH_MS = 60_000;

/** The change request the session opened, read from its code host. Reads nothing until `enabled`. */
export function useSessionChangeRequest(sessionId: string | undefined, { enabled }: { enabled: boolean }) {
  const { baseUrl } = useApiConfig();
  return useQuery({
    queryKey: queryKeys.sessionChangeRequest(sessionId),
    queryFn: sessionId && enabled ? () => getSessionChangeRequest(baseUrl, sessionId) : skipToken,
    staleTime: 30_000,
    refetchInterval: CHANGE_REQUEST_REFRESH_MS,
  });
}

export interface RebaseChangeRequestTarget {
  sessionId: string;
  factoryId: string | undefined;
  workspacePath: string;
}

export function useRebaseSessionChangeRequest(
  { sessionId, factoryId, workspacePath }: RebaseChangeRequestTarget,
  { noun, onSuccess }: { noun: string; onSuccess?: (result: RebasedSessionChangeRequest) => void },
) {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['rebase-session-change-request', sessionId],
    mutationFn: () => rebaseSessionChangeRequest(baseUrl, sessionId),
    onSuccess: result => {
      // The checkout sits on new commits, so everything read from it is stale.
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessionChangeRequest(sessionId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChanges(workspacePath) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceTreeScope(workspacePath) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceFileScope(workspacePath) });
      void invalidateSessionQueries(queryClient, factoryId);
      // A checkout that could not follow comes with instructions; the caller keeps those on screen.
      if (result.pending) {
        toast(`Still rebasing the ${noun}. The session moves onto the rebased branch when the code host finishes.`);
      } else if (result.checkoutSynced) {
        toast(`Rebased the ${noun}. The session is on the rebased branch.`);
      }
      onSuccess?.(result);
    },
  });
}
