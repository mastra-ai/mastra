import type { App } from '@modelcontextprotocol/ext-apps';
import { useQuery } from '@tanstack/react-query';
import { loadSpan } from './span-record';

/**
 * A span's record, through `get_span`; `data` is absent once loaded when the span wasn't found. Keyed by the
 * trace's `deliveryId`, so the span reloads when its trace is handed again.
 */
export function useMcpSpan(app: App, traceId: string, spanId: string, deliveryId: number) {
  return useQuery({
    queryKey: ['mcp-span', traceId, spanId, deliveryId],
    queryFn: () => loadSpan(app, traceId, spanId),
    select: result => result.span,
  });
}
