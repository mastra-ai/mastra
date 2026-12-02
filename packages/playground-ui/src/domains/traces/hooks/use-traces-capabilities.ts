import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';

/**
 * What a server that can't report its capabilities supports: none of the optional APIs. Servers older than
 * the capabilities endpoint list traces through `GET /observability/traces/light`, so the explorer does too.
 */
export const LEGACY_OBSERVABILITY_CAPABILITIES: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: null,
  capabilities: {
    metrics: false,
    logs: false,
    discovery: {
      entityTypes: false,
      entityNames: false,
      serviceNames: false,
      environments: false,
      tags: false,
      metrics: false,
    },
    deltaPolling: false,
    traceQuery: false,
    traceQueryAggregatedRoots: false,
    traceQueryTokenSearch: false,
    spanQueryTokenSearch: false,
    traceAggregateTokenSearch: false,
    spanAggregateTokenSearch: false,
    traceQueryRootDuration: false,
    traceQueryContextIds: false,
    traceQueryContextFields: false,
    traceQueryTimeToFirstChunk: false,
    traceQueryRootSpanFields: false,
    traceQueryRootEntityId: false,
    traceQueryTimeToFirstChunkSort: false,
    traceQueryTimeToFirstToken: false,
    traceQueryTimeToFirstTokenSort: false,
    traceQueryDiscovery: false,
    traceQueryTenantScope: false,
    traceAggregate: false,
    spanAggregate: false,
    threadQuery: false,
    threadQueryRows: false,
    spanQuery: false,
    spanQueryDurationSort: false,
    spanQueryModelProviderSort: false,
    spanQueryContextFields: false,
    spanQueryModelFields: false,
    spanAggregateModelDimensions: false,
    aggregateTimeToFirstMeasures: false,
    spanQueryOutcomeFields: false,
    traceQueryOutcomeFields: false,
    feedback: false,
    feedbackReplacement: false,
  },
};

/**
 * The store's capabilities as the traces page renders them: `TracesPageSkeleton` while `isLoading`, then the
 * explorer. A server that can't report them (it predates the endpoint, or the request failed) gets
 * `LEGACY_OBSERVABILITY_CAPABILITIES`, so its traces still list through the legacy endpoint, and a failing
 * list shows its own error.
 */
export type TracesCapabilitiesQuery =
  | { isLoading: true; data?: undefined }
  | { isLoading: false; data: GetObservabilityCapabilitiesResponse };

/** The store's capabilities for the traces explorer, through the Mastra client. */
export function useTracesCapabilities(): TracesCapabilitiesQuery {
  const { data, isPending, isError } = useObservabilityCapabilities();
  if (isPending) return { isLoading: true };
  return { isLoading: false, data: isError ? LEGACY_OBSERVABILITY_CAPABILITIES : data };
}
