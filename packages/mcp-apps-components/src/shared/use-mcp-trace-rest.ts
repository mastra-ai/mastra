import type { App } from '@modelcontextprotocol/ext-apps';
import { useQuery } from '@tanstack/react-query';
import { loadRest } from './light-trace';
import type { LightTrace } from './light-trace';

/** The spans of `trace` after its first page, through `get_trace`; off when the first page holds them all. */
export function useMcpTraceRest(app: App, trace: LightTrace) {
  return useQuery({
    queryKey: ['mcp-trace-rest', trace.traceId, trace.nextOffset],
    queryFn: () => loadRest(app, trace),
    enabled: trace.nextOffset !== undefined,
  });
}
