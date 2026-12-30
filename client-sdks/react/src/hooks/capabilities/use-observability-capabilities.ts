import type { MastraClient } from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraQueryOptions } from '../shared/query-options';

const OBSERVABILITY_CAPABILITIES_STALE_TIME = 24 * 60 * 60 * 1000;

type ObservabilityCapabilitiesResponse = Awaited<ReturnType<MastraClient['getObservabilityCapabilities']>>;

export const useObservabilityCapabilities = <TData = ObservabilityCapabilitiesResponse>({
  queryOptions,
}: { queryOptions?: MastraQueryOptions<ObservabilityCapabilitiesResponse, TData> } = {}): UseQueryResult<
  TData,
  Error
> => {
  const client = useMastraClient();

  return useQuery({
    queryKey: ['observability-capabilities'],
    queryFn: () => client.getObservabilityCapabilities(),
    retry: false,
    // A failed request isn't sent again when another part of the page mounts: the traces page swaps its skeleton
    // for the explorer once this settles, so each retry would put the skeleton back and loop.
    retryOnMount: false,
    staleTime: OBSERVABILITY_CAPABILITIES_STALE_TIME,
    ...queryOptions,
  });
};
