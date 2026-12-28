import type { McpServerListResponse } from '@mastra/client-js';

export const emptyMcpServers: McpServerListResponse = { servers: [], next: null, total_count: 0 };
