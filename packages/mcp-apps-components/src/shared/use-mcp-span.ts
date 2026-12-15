import type { App } from '@modelcontextprotocol/ext-apps';
import { useQuery } from '@tanstack/react-query';
import { loadSpan } from './span-record';

type SpanQueryKey = readonly ['mcp-span', string, string, number];

/** The record a query keyed `[_, traceId, spanId]` loaded, when it is the same span as the one now asked for. */
const sameSpanRecord =
  (traceId: string, spanId: string) =>
  <T>(previous: T | undefined, previousQuery: { queryKey: SpanQueryKey } | undefined) =>
    previousQuery?.queryKey[1] === traceId && previousQuery.queryKey[2] === spanId ? previous : undefined;

/**
 * A span's record, through `get_span`; `data` is absent once loaded when the span wasn't found. Keyed by the
 * trace's `deliveryId`, so the span reloads when its trace is handed again; the record it had stays on screen
 * meanwhile.
 */
export function useMcpSpan(app: App, traceId: string, spanId: string, deliveryId: number) {
  const queryKey: SpanQueryKey = ['mcp-span', traceId, spanId, deliveryId];
  return useQuery({
    queryKey,
    queryFn: () => loadSpan(app, traceId, spanId),
    placeholderData: sameSpanRecord(traceId, spanId),
    select: result => result.span,
  });
}
