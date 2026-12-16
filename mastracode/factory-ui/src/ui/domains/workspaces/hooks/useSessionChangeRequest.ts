import { toast } from '@mastra/playground-ui/components/Toaster';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { useApiConfig } from '../../../../api/config';
import { queryKeys } from '../../../../api/keys';
import { invalidateSessionQueries } from '../../../../hooks/useWorkspaces';
import { getSessionChangeRequest, rebaseSessionChangeRequest } from '../services/user-sessions';
import type { RebaseConfirmation, RebasedSessionChangeRequest } from '../services/user-sessions';

/** How often an open panel asks the code host again: a change request falls behind without the session doing anything. */
export const CHANGE_REQUEST_REFRESH_MS = 60_000;

/** How often an open panel follows a rebase the code host is still running. */
export const PENDING_REBASE_REFRESH_MS = 3_000;

/** The change request the session opened, read from its code host for sessions that support rebasing. */
export function useSessionChangeRequest(target: RebaseChangeRequestTarget | undefined) {
  const { baseUrl } = useApiConfig();
  const queryClient = useQueryClient();
  const { sessionId, factoryId, workspacePath } = target ?? {};
  const query = useQuery({
    queryKey: queryKeys.sessionChangeRequest(sessionId),
    queryFn: sessionId ? () => getSessionChangeRequest(baseUrl, sessionId) : skipToken,
    staleTime: 30_000,
    refetchInterval: query =>
      query.state.data?.rebase?.status === 'pending' ? PENDING_REBASE_REFRESH_MS : CHANGE_REQUEST_REFRESH_MS,
  });

  // GitLab can finish between the immediate refetch after a 202 and the first status read.
  // Refresh once per completed attempt even when this panel never saw it pending.
  const result = query.data?.rebase;
  const completedId = result?.status === 'synced' || result?.status === 'unsynced' ? result.id : undefined;
  useEffect(() => {
    if (completedId && workspacePath) refreshCheckout(queryClient, workspacePath, factoryId);
  }, [completedId, queryClient, workspacePath, factoryId]);
  return query;
}

export interface RebaseChangeRequestTarget {
  sessionId: string;
  factoryId: string | undefined;
  workspacePath: string;
}

/** Refetches everything read from the session's checkout, for after a rebase moved it onto new commits. */
function refreshCheckout(queryClient: QueryClient, workspacePath: string, factoryId: string | undefined) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChanges(workspacePath) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceTreeScope(workspacePath) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceFileScope(workspacePath) });
  void invalidateSessionQueries(queryClient, factoryId);
}

export function useRebaseSessionChangeRequest(
  target: RebaseChangeRequestTarget,
  { noun, onSuccess }: { noun: string; onSuccess?: (result: RebasedSessionChangeRequest) => void },
) {
  const { baseUrl } = useApiConfig();
  const { sessionId } = target;
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ['rebase-session-change-request', sessionId],
    mutationFn: (confirmation: RebaseConfirmation) => rebaseSessionChangeRequest(baseUrl, sessionId, confirmation),
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessionChangeRequest(sessionId) });
    },
    onSuccess: result => {
      // The checkout sits on new commits, so everything read from it is stale. A rebase still
      // running is followed through the change request, which this refetches too.
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessionChangeRequest(sessionId) });
      refreshCheckout(queryClient, target.workspacePath, target.factoryId);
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
