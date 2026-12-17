import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { CatalogConnection, ToolCatalogState } from '@mastra/playground-ui/domains/factory';
import type { ToolSource } from '@mastra/playground-ui/domains/chat/activity';

import { useApiConfig } from '../api/config';
import { queryKeys } from '../api/keys';
import { listToolCatalog } from '../ui/domains/factory/services/toolCatalog';
import { useConnectToolsQuery } from './useConnectTools';

export function useToolCatalogQuery() {
  const { baseUrl } = useApiConfig();
  return useQuery({
    queryKey: queryKeys.toolCatalog(),
    queryFn: () => listToolCatalog(baseUrl),
    retry: false,
  });
}

/** Names a tool by the integration that provides it in the catalog, using exact tool ids. */
export function toolSourceFromCatalog(
  tools: readonly { id: string; integrationName?: string }[] | undefined,
): ToolSource | undefined {
  const names = new Map<string, string>();
  for (const tool of tools ?? []) {
    if (tool.integrationName) names.set(tool.id, tool.integrationName);
  }
  return names.size > 0 ? toolName => names.get(toolName) : undefined;
}

/**
 * The tool catalog as the phase editor and Settings → Tools show it. Connect tools come grouped by the project's
 * live connections; when those can't be listed (Connect off, or the Platform failing), they share one group.
 */
export function useToolCatalogState(): ToolCatalogState {
  const { status, data, refetch } = useToolCatalogQuery();
  const connect = useConnectToolsQuery();
  // Custom tools can be a connection's tools too, so they wait for the connections to be grouped.
  const hasConnectTools = data?.tools.some(tool => tool.group === 'connect' || tool.group === 'custom') ?? false;
  const connections = useMemo(
    (): CatalogConnection[] | undefined =>
      connect.data?.connections
        .filter(connection => connection.status === 'active')
        .map(connection => ({ integrationId: connection.integrationId, name: connection.providerName })),
    [connect.data],
  );
  const connectPending = hasConnectTools && connect.isPending;
  return useMemo((): ToolCatalogState => {
    if (status === 'pending' || connectPending) return { status: 'pending' };
    if (status === 'error' || !data) return { status: 'error', onRetry: () => void refetch() };
    return {
      status: 'success',
      tools: data.tools,
      ...(data.problem ? { problem: data.problem } : {}),
      ...(connections ? { connections } : {}),
    };
  }, [status, data, refetch, connectPending, connections]);
}
