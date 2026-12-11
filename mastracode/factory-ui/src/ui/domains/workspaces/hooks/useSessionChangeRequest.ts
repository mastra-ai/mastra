import { toast } from '@mastra/playground-ui/components/Toaster';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { useApiConfig } from '../../../../api/config';
import { queryKeys } from '../../../../api/keys';
import { invalidateSessionQueries } from '../../../../hooks/useWorkspaces';
import { getSessionChangeRequest, rebaseSessionChangeRequest } from '../services/user-sessions';
import type { RebasedSessionChangeRequest } from '../services/user-sessions';

/** How often an open panel asks the code host again: a change request falls behind without the session doing anything. */
export const CHANGE_REQUEST_REFRESH_MS = 60_000;

/** How often an open panel follows a rebase the code host is still running. */
export const PENDING_REBASE_REFRESH_MS = 3_000;

/** The change request the session opened, read from its code host. Reads nothing until `enabled`. */
export function useSessionChangeRequest(sessionId: string | undefined, { enabled }: { enabled: boolean }) {
  const { baseUrl } = useApiConfig();
  return useQuery({
    queryKey: queryKeys.sessionChangeRequest(sessionId),
    queryFn: sessionId && enabled ? () => getSessionChangeRequest(baseUrl, sessionId) : skipToken,
    staleTime: 30_000,
    refetchInterval: query =>
      query.state.data?.rebase?.status === 'pending' ? PENDING_REBASE_REFRESH_MS : CHANGE_REQUEST_REFRESH_MS,
  });
}

export interface RebaseChangeRequestTarget {
  sessionId: string;
  factoryId: string | undefined;
  workspacePath: string;
}

/** Refetches everything read from the session's checkout, for after a rebase moved it onto new commits. */
export function useRefreshSessionCheckout({ sessionId, factoryId, workspacePath }: RebaseChangeRequestTarget) {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.sessionChangeRequest(sessionId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChanges(workspacePath) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceTreeScope(workspacePath) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceFileScope(workspacePath) });
    void invalidateSessionQueries(queryClient, factoryId);
  }, [queryClient, sessionId, factoryId, workspacePath]);
}

export function useRebaseSessionChangeRequest(
  target: RebaseChangeRequestTarget,
  { noun, onSuccess }: { noun: string; onSuccess?: (result: RebasedSessionChangeRequest) => void },
) {
  const { baseUrl } = useApiConfig();
  const { sessionId } = target;
  const refreshCheckout = useRefreshSessionCheckout(target);
  return useMutation({
    mutationKey: ['rebase-session-change-request', sessionId],
    mutationFn: () => rebaseSessionChangeRequest(baseUrl, sessionId),
    onSuccess: result => {
      // The checkout sits on new commits, so everything read from it is stale. A rebase still
      // running is followed through the change request, which this refetches too.
      refreshCheckout();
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
