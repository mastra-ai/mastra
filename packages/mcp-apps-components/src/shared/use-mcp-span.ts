import type { App } from '@modelcontextprotocol/ext-apps';
import { useQuery } from '@tanstack/react-query';
import { loadSpan } from './span-record';

/** A span's record, through `get_span`; `data` is absent once loaded when the span wasn't found. */
export function useMcpSpan(app: App, traceId: string, spanId: string) {
  return useQuery({
    queryKey: ['mcp-span', traceId, spanId],
    queryFn: () => loadSpan(app, traceId, spanId),
    select: result => result.span,
  });
}
