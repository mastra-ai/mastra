import type { App } from '@modelcontextprotocol/ext-apps';
import { useQuery } from '@tanstack/react-query';
import { loadTrace } from './light-trace';

/** A trace's first page, through `get_trace`. */
export function useMcpTrace(app: App, traceId: string) {
  return useQuery({ queryKey: ['mcp-trace', traceId], queryFn: () => loadTrace(app, traceId) });
}
