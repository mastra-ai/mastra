import { queryOptions, useQuery } from '@tanstack/react-query';

import { useApiConfig } from '../api/config';
import type { ApiClient } from '../api/client';
import { queryKeys } from '../api/keys';

export interface McpToolInfo {
  name: string;
  title: string;
  readOnly: boolean;
}

/** This Factory's MCP endpoint, as `GET /web/config/mcp` reports it. */
export interface McpSetup {
  url: string;
  tools: McpToolInfo[];
}

export function mcpSetupQueryOptions(client: ApiClient) {
  return queryOptions({
    queryKey: queryKeys.mcpSetup(),
    queryFn: () => client.get<McpSetup>('/web/config/mcp'),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function useMcpSetup() {
  const { client } = useApiConfig();
  return useQuery(mcpSetupQueryOptions(client));
}
