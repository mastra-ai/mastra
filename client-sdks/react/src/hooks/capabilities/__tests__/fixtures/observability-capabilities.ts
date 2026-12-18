import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';

export const traceQueryCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    metrics: true,
    logs: true,
    discovery: {
      entityTypes: true,
      entityNames: true,
      serviceNames: true,
      environments: true,
      tags: true,
      metrics: true,
    },
    deltaPolling: true,
    traceQuery: true,
    traceQueryRootDuration: true,
    traceQueryDiscovery: true,
    traceQueryTenantScope: true,
    traceQueryContextIds: true,
    traceQueryTimeToFirstChunk: true,
    traceQueryRootSpanFields: true,
    traceQueryRootEntityId: true,
    traceQueryTimeToFirstChunkSort: true,
    traceQueryTimeToFirstToken: true,
    traceQueryTimeToFirstTokenSort: true,
    traceAggregate: true,
    spanAggregate: true,
    threadQuery: true,
    threadQueryRows: true,
    spanQuery: true,
    spanQueryContextFields: true,
    feedback: true,
    // Capabilities added after these fixtures; the hooks under test do not read them.
    traceQueryAggregatedRoots: false,
    traceQueryTokenSearch: false,
    spanQueryTokenSearch: false,
    traceAggregateTokenSearch: false,
    spanAggregateTokenSearch: false,
    traceQueryContextFields: false,
    spanQueryDurationSort: false,
    spanQueryModelProviderSort: false,
    spanQueryModelFields: false,
    spanAggregateModelDimensions: false,
    aggregateTimeToFirstMeasures: false,
    spanQueryOutcomeFields: false,
    traceQueryOutcomeFields: false,
    feedbackReplacement: false,
    annotationAggregate: false,
    traceScores: true,
    traceScoreById: true,
  },
};

export const noFeedbackCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    feedback: false,
  },
};

export const legacyTraceCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageLibSQL',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    traceQuery: false,
    traceQueryRootDuration: false,
    traceQueryDiscovery: false,
    traceQueryTenantScope: false,
    traceQueryContextIds: false,
    traceQueryTimeToFirstChunk: false,
    traceQueryRootSpanFields: false,
    traceQueryRootEntityId: false,
    traceQueryTimeToFirstChunkSort: false,
    traceQueryTimeToFirstToken: false,
    traceQueryTimeToFirstTokenSort: false,
    traceAggregate: false,
    spanAggregate: false,
    threadQuery: false,
    spanQuery: false,
  },
};

/** Store answers legacy thread queries (thread ids only) but not thread rows. */
export const noThreadRowsCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    threadQueryRows: false,
  },
};

/** Store runs trace queries but does not declare `trace-aggregate`. */
export const noTraceAggregateCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    traceAggregate: false,
  },
};

/** Response from a server released before the `traceAggregate` key existed. */
export const preAggregateCapabilities = {
  observabilityStorageType: 'ObservabilityStorageClickhouseVNext',
  capabilities: Object.fromEntries(
    Object.entries(traceQueryCapabilities.capabilities).filter(([key]) => key !== 'traceAggregate'),
  ),
};

/** Store runs span queries but does not declare `span-aggregate`. */
export const noSpanAggregateCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    spanAggregate: false,
  },
};

/** Response from a server released before the `spanAggregate` key existed. */
export const preSpanAggregateCapabilities = {
  observabilityStorageType: 'ObservabilityStorageClickhouseVNext',
  capabilities: Object.fromEntries(
    Object.entries(traceQueryCapabilities.capabilities).filter(([key]) => key !== 'spanAggregate'),
  ),
};

/** Store declares `trace-query` but not `trace-query-root-duration`. */
export const noRootDurationCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    traceQueryRootDuration: false,
  },
};

/** Store runs trace queries but does not declare `delta-polling` (or the feature flag is off). */
export const noDeltaPollingCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    deltaPolling: false,
  },
};

/** Store declares `trace-query` but not `trace-query-discovery` (or the core lacks the discovery planners). */
export const traceQueryWithoutDiscoveryCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    traceQueryDiscovery: false,
  },
};
