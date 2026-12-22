import type { SubmitVaultCredentialRequestParams, VaultCredentialRequestResponse } from '@mastra/client-js';
import type { UseMutationResult } from '@tanstack/react-query';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';

/**
 * Submit or decline a Vault credential request.
 *
 * Mutation variables hold the entered secrets, so they are dropped from the mutation cache as soon as
 * nothing observes them. Call `reset()` once settled to drop them while still mounted.
 */
export const useAnswerVaultRequest = ({
  requestId,
}: {
  requestId: string;
}): UseMutationResult<VaultCredentialRequestResponse, Error, SubmitVaultCredentialRequestParams | 'decline'> => {
  const client = useMastraClient();
  const queryClient = useQueryClient();
  const queryKey = ['vault-request', requestId];

  return useMutation<VaultCredentialRequestResponse, Error, SubmitVaultCredentialRequestParams | 'decline'>({
    gcTime: 0,
    mutationFn: answer =>
      answer === 'decline' ? client.declineVaultRequest(requestId) : client.submitVaultRequest(requestId, answer),
    onSuccess: request => queryClient.setQueryData(queryKey, request),
    // The request may have expired or been answered elsewhere.
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });
};
