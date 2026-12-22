import type { VaultCredentialRequestResponse } from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraQueryOptions } from '../shared/query-options';

export const useVaultRequest = <TData = VaultCredentialRequestResponse>({
  requestId,
  queryOptions,
}: {
  requestId: string;
  queryOptions?: MastraQueryOptions<VaultCredentialRequestResponse, TData>;
}): UseQueryResult<TData, Error> => {
  const client = useMastraClient();

  return useQuery<VaultCredentialRequestResponse, Error, TData>({
    queryKey: ['vault-request', requestId],
    queryFn: () => client.getVaultRequest(requestId),
    ...queryOptions,
  });
};
