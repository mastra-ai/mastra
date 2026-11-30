import { queryOptions, useQuery } from '@tanstack/react-query';

import { useApiConfig } from '../api/config';

export const MASTRA_ALERTS_STATUS_KEY = ['mastra-alerts', 'status'] as const;

export interface MastraAlertsStatus {
  enabled: boolean;
  configured: boolean;
  reason: 'ready' | 'missing_config' | 'organization_required' | 'auth_required';
  connected?: boolean;
}

/** Mastra Alerts status, or `null` when this deployment has no Platform credentials (404), so the integration isn't installed. */
export function mastraAlertsStatusQueryOptions(baseUrl: string) {
  return queryOptions({
    queryKey: MASTRA_ALERTS_STATUS_KEY,
    queryFn: async () => {
      const res = await fetch(`${baseUrl}/web/mastra-alerts/status`, {
        headers: { Accept: 'application/json' },
        credentials: 'include',
      });
      if (res.status === 404) return null;
      if (!res.ok && res.status !== 401) throw new Error(`Request failed (${res.status})`);
      return (await res.json()) as MastraAlertsStatus;
    },
    retry: false,
  });
}

export function useMastraAlertsStatusQuery() {
  const { baseUrl } = useApiConfig();
  return useQuery(mastraAlertsStatusQueryOptions(baseUrl));
}
