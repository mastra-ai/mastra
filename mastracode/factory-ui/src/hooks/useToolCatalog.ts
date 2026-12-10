import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { ToolCatalogState } from '@mastra/playground-ui/domains/factory';

import { useApiConfig } from '../api/config';
import { queryKeys } from '../api/keys';
import { listToolCatalog } from '../ui/domains/factory/services/toolCatalog';

export function useToolCatalogQuery() {
  const { baseUrl } = useApiConfig();
  return useQuery({
    queryKey: queryKeys.toolCatalog(),
    queryFn: () => listToolCatalog(baseUrl),
    retry: false,
  });
}

/** The tool catalog as the phase editor and Settings → Tools show it. */
export function useToolCatalogState(): ToolCatalogState {
  const { status, data, refetch } = useToolCatalogQuery();
  return useMemo((): ToolCatalogState => {
    if (status === 'pending') return { status: 'pending' };
    if (status === 'error' || !data) return { status: 'error', onRetry: () => void refetch() };
    return { status: 'success', tools: data.tools, ...(data.problem ? { problem: data.problem } : {}) };
  }, [status, data, refetch]);
}
