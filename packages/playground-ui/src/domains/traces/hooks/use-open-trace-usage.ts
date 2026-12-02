import { useTraceUsage } from '@mastra/react/hooks/traces';
import type { TraceUsageSummary } from '../trace-list-columns';

export type UseOpenTraceUsageArgs = {
  /** The trace open in the panel. */
  traceId?: string;
  /** The traces listed next to it: a listed trace reads its usage from the list's query. */
  listedTraceIds: string[];
  /** Loads only while on: a usage column shows, the store reports metrics, and the list has loaded. */
  enabled: boolean;
  /** Refreshes with the list's polling. Defaults to `true`, like the traces list. */
  autoRefetch?: boolean;
};

/**
 * The token and estimated-cost totals of the open trace, through the Mastra client. A listed trace shares
 * the list's usage query (same key), so React Query serves it from cache; a deep-linked one asks for its own.
 */
export function useOpenTraceUsage({
  traceId,
  listedTraceIds,
  enabled,
  autoRefetch = true,
}: UseOpenTraceUsageArgs): TraceUsageSummary | undefined {
  const isListed = !!traceId && listedTraceIds.includes(traceId);
  const ownTraceIds = traceId ? [traceId] : [];
  const { data } = useTraceUsage({ traceIds: isListed ? listedTraceIds : ownTraceIds, enabled, autoRefetch });
  return traceId ? data?.get(traceId) : undefined;
}
