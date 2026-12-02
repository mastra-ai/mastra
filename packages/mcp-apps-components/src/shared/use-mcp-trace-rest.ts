import type { App } from '@modelcontextprotocol/ext-apps';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { loadRest } from './light-trace';
import type { LightTrace } from './light-trace';

/**
 * Every span of `trace`, its later pages through `get_trace`; off when the first page holds them all. Keyed by
 * `deliveryId`, so a trace handed again loads its later pages again instead of showing ones built on an older first page.
 */
export function useMcpTraceRest(app: App, trace: LightTrace, deliveryId: number) {
  const hasLaterPages = trace.nextOffset !== undefined;
  return useQuery({
    queryKey: ['mcp-trace-rest', trace.traceId, deliveryId],
    queryFn: () => loadRest(app, trace),
    // While a trace handed again loads its later pages, its previous delivery's spans stand in (see
    // `spansToShow`). A delivery that is whole on its first page replaces them at once.
    placeholderData: hasLaterPages ? keepPreviousData : undefined,
    enabled: hasLaterPages,
  });
}
