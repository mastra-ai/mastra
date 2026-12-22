import type { SubmitVaultCredentialRequestParams, SubmitVaultCredentialRequestResponse } from '@mastra/client-js';
import type { UseMutationResult } from '@tanstack/react-query';
import { useMutation } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';

/**
 * Store what the user entered for a Vault credential request.
 *
 * Mutation variables hold the entered secrets, so they are dropped from the mutation cache as soon as
 * nothing observes them. Call `reset()` once settled to drop them while still mounted.
 */
export const useSubmitVaultRequest = (): UseMutationResult<
  SubmitVaultCredentialRequestResponse,
  Error,
  SubmitVaultCredentialRequestParams
> => {
  const client = useMastraClient();
  return useMutation<SubmitVaultCredentialRequestResponse, Error, SubmitVaultCredentialRequestParams>({
    gcTime: 0,
    mutationFn: answer => client.submitVaultRequest(answer),
  });
};
