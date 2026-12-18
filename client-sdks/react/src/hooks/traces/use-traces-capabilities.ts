import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '../capabilities/use-observability-capabilities';
import { isRejectedListRequest } from '../observability/list-polling';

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
    annotationAggregate: false,
    traceScores: false,
    traceScoreById: false,
  },
};

/**
 * What the explorer assumes when the capabilities request fails without the server refusing it (a 5xx or a
 * network error): the trace query API, feedback and field discovery, and none of the optional query fields.
 */
export const ASSUMED_OBSERVABILITY_CAPABILITIES: GetObservabilityCapabilitiesResponse = {
  ...LEGACY_OBSERVABILITY_CAPABILITIES,
  capabilities: {
    ...LEGACY_OBSERVABILITY_CAPABILITIES.capabilities,
    traceQuery: true,
    traceQueryDiscovery: true,
    feedback: true,
  },
};

/**
 * The store's capabilities as a traces page renders them: its skeleton while `isLoading`, then the
 * explorer. Capabilities the server reported stay in use when a later refresh fails. A server that refuses
 * the request (a 4xx: it predates the endpoint, or an MCP App's capabilities tool failed) gets
 * `LEGACY_OBSERVABILITY_CAPABILITIES`, so its traces still list through the legacy endpoint; any other failure
 * gets `ASSUMED_OBSERVABILITY_CAPABILITIES`. A failing list shows its own error.
 */
export type TracesCapabilitiesQuery =
  | { isLoading: true; data?: undefined }
  | { isLoading: false; data: GetObservabilityCapabilitiesResponse };

const capabilitiesAfterFailure = (error: Error | null) =>
  isRejectedListRequest(error) ? LEGACY_OBSERVABILITY_CAPABILITIES : ASSUMED_OBSERVABILITY_CAPABILITIES;

/** The store's capabilities for the traces explorer, through the Mastra client. */
export function useTracesCapabilities(): TracesCapabilitiesQuery {
  const { data, isPending, error } = useObservabilityCapabilities();
  if (isPending) return { isLoading: true };
  if (data) return { isLoading: false, data };
  return { isLoading: false, data: capabilitiesAfterFailure(error) };
}
