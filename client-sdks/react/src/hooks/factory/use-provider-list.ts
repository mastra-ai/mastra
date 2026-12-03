import type { CustomProviderInfo, ProviderInfo } from '@mastra/client-js';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useFactoryWeb } from './context';
import { customProvidersQueryOptions, useCustomProviderActions } from './use-custom-providers';
import type { CustomProviderActions } from './use-custom-providers';
import { providersQueryOptions, useProviderCredentialActions } from './use-factory-web';
import type { ProviderCredentialActions } from './use-factory-web';

export interface ProviderListData {
  providers: ProviderInfo[];
  /** Whether the viewer may write org-wide keys. */
  orgKeyAdmin: boolean;
}

export interface ProviderListState {
  isPending: boolean;
  error: Error | null;
  /** Reads again what failed. */
  retry: () => void;
  data: ProviderListData | undefined;
  actions: ProviderCredentialActions;
}

export interface ProviderListWithCustomEndpointsState extends Omit<ProviderListState, 'data'> {
  data: (ProviderListData & { customProviders: CustomProviderInfo[] }) | undefined;
  customProviderActions: CustomProviderActions;
}

/**
 * What a provider list reads and writes: the providers, whether the viewer may write org-wide keys, and the
 * credential writes. The host shows its skeleton while `isPending`, its error part (with `retry`) when `data` is
 * missing after that, and the list once `data` arrives.
 */
export function useProviderList(): ProviderListState {
  const query = useQuery(providersQueryOptions(useFactoryWeb()));
  const actions = useProviderCredentialActions();
  const { refetch } = query;
  const retry = useCallback(() => void refetch(), [refetch]);
  const data = useMemo(
    // A server that does not report `orgKeyAdmin` leaves the check to its write routes.
    () => query.data && { providers: query.data.providers, orgKeyAdmin: query.data.orgKeyAdmin ?? true },
    [query.data],
  );
  return { isPending: query.isPending, error: query.error, retry, data, actions };
}

/** `useProviderList` plus the custom OpenAI-compatible endpoints and their writes. `retry` reads again what failed. */
export function useProviderListWithCustomEndpoints(): ProviderListWithCustomEndpointsState {
  const list = useProviderList();
  const custom = useQuery(customProvidersQueryOptions(useFactoryWeb()));
  const customProviderActions = useCustomProviderActions();
  const error = list.error ?? custom.error;
  const { retry: retryProviders } = list;
  const { refetch: refetchCustom, isError: customFailed } = custom;
  const retry = useCallback(() => {
    if (list.error) retryProviders();
    if (customFailed) void refetchCustom();
  }, [list.error, retryProviders, customFailed, refetchCustom]);
  const data = useMemo(
    () => list.data && custom.data && { ...list.data, customProviders: custom.data },
    [list.data, custom.data],
  );
  return {
    isPending: !data && !error,
    error,
    retry,
    data,
    actions: list.actions,
    customProviderActions,
  };
}
