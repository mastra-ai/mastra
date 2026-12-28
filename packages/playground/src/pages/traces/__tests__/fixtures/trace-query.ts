import type {
  GetObservabilityCapabilitiesResponse,
  GetSpanResponse,
  GetTraceQueryFieldsResponse,
  GetTraceQueryValuesResponse,
  TraceQueryKeysetTraceResponse,
} from '@mastra/client-js';
import { SpanType } from '@mastra/core/observability';
import { TraceStatus } from '@mastra/core/storage';

export const emptyTraceQueryFields: GetTraceQueryFieldsResponse = {
  canonicalFields: [],
  observedFields: [],
  observedFieldsTruncated: false,
};

export const traceQueryFieldsWithRegion: GetTraceQueryFieldsResponse = {
  canonicalFields: [],
  observedFields: [
    {
      path: 'metadata.region',
      valueKind: 'string',
      operators: ['eq', 'ne', 'in', 'notIn', 'exists', 'notExists'],
      valueSuggestions: true,
      occurrences: 12,
    },
  ],
  observedFieldsTruncated: false,
};

/** Nested paths collapse to their top-level key for the columns picker. */
export const traceQueryFieldsWithNestedTenant: GetTraceQueryFieldsResponse = {
  canonicalFields: [],
  observedFields: [
    {
      path: 'metadata.tenant.id',
      valueKind: 'string',
      operators: ['eq', 'ne', 'in', 'notIn', 'exists', 'notExists'],
      valueSuggestions: true,
      occurrences: 3,
    },
    {
      path: 'metadata.tenant.name',
      valueKind: 'string',
      operators: ['eq', 'ne', 'in', 'notIn', 'exists', 'notExists'],
      valueSuggestions: true,
      occurrences: 3,
    },
  ],
  observedFieldsTruncated: false,
};

export const traceQueryRegionValues: GetTraceQueryValuesResponse = {
  values: [
    { value: 'eu-west', count: 8 },
    { value: 'us-east', count: 4 },
  ],
  valuesTruncated: false,
};

export const traceQuerySpanModelValues: GetTraceQueryValuesResponse = {
  values: [
    { value: 'gpt-4o', count: 20 },
    { value: 'claude-sonnet-4', count: 5 },
  ],
  valuesTruncated: false,
};

export const traceQueryPage: TraceQueryKeysetTraceResponse = {
  traces: [
    {
      traceId: 'trace-a',
      rootSpanId: 'span-a',
      name: 'Studio preview agent',
      createdAt: '2026-09-15T12:00:00.000Z',
      startedAt: '2026-09-15T12:00:00.000Z',
      endedAt: '2026-09-15T12:00:01.000Z',
      status: 'success',
      entityId: null,
      entityName: null,
      entityType: null,
      environment: null,
      parentSpanId: null,
      metadata: null,
      inputPreview: null,
      threadId: null,
      resourceId: null,
    },
  ],
  page: { next: null },
};

export const TRACES_PAGE_TWO_CURSOR = 'traces-page-two';

/** `traceQueryPage` with a second page behind it. */
export const traceQueryFirstOfTwoPages: TraceQueryKeysetTraceResponse = {
  ...traceQueryPage,
  page: { next: TRACES_PAGE_TWO_CURSOR },
};

export const traceQuerySecondPage: TraceQueryKeysetTraceResponse = {
  traces: [{ ...traceQueryPage.traces[0], traceId: 'trace-b', rootSpanId: 'span-b', name: 'Second page agent' }],
  page: { next: null },
};

export const fullErrorMessage =
  'This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 21837.';

/** What the trace list stores for a failed row: the start of its error. */
export const errorPreview = `${fullErrorMessage.slice(0, 60)}…`;

export const failedTraceQueryPage: TraceQueryKeysetTraceResponse = {
  traces: [
    {
      ...traceQueryPage.traces[0],
      traceId: 'trace-failed',
      rootSpanId: 'span-failed',
      status: 'error',
      errorPreview,
    },
  ],
  page: { next: null },
};

export const failedSpanDetail: GetSpanResponse = {
  span: {
    traceId: 'trace-failed',
    spanId: 'span-failed',
    parentSpanId: null,
    name: 'Studio preview agent',
    spanType: SpanType.AGENT_RUN,
    isEvent: false,
    status: TraceStatus.ERROR,
    startedAt: new Date('2026-09-15T12:00:00.000Z'),
    endedAt: new Date('2026-09-15T12:00:01.000Z'),
    createdAt: new Date('2026-09-15T12:00:00.000Z'),
    updatedAt: null,
    error: { name: 'AI_APICallError', message: fullErrorMessage },
  },
};

export const traceQueryPageWithThreadAndEnvironment: Awaited<ReturnType<MastraClient['queryTraces']>> = {
  traces: [
    {
      ...traceQueryPage.traces[0],
      traceId: 'trace-env',
      rootSpanId: 'span-env',
      environment: 'production',
      threadId: 'thread-42',
    },
  ],
  page: { next: null },
};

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
    threadQuery: true,
    spanQuery: true,
    feedback: true,
    traceScores: true,
    traceScoreById: true,
  },
};

/** Store that also returns thread rows, so Studio can offer the threads view. */
export const threadRowsCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    threadQueryRows: true,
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
    threadQuery: false,
    spanQuery: false,
    feedback: false,
  },
};

/** Store runs trace queries but cannot filter on the root span duration. */
export const noRootDurationCapabilities: GetObservabilityCapabilitiesResponse = {
  observabilityStorageType: 'ObservabilityStorageDuckDB',
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    traceQueryRootDuration: false,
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

/** Canonical trace-scope descriptors as returned by `/traces/query/fields` (subset). */
export const traceQueryFieldsWithTags: GetTraceQueryFieldsResponse = {
  canonicalFields: [
    {
      path: 'tags',
      valueKind: 'array',
      operators: ['includes', 'notIncludes', 'exists', 'notExists'],
      valueSuggestions: true,
    },
  ],
  observedFields: [],
  observedFieldsTruncated: false,
};

export const traceQueryTagValues: GetTraceQueryValuesResponse = {
  values: [
    { value: 'manual-review', count: 3 },
    { value: 'production', count: 7 },
  ],
  valuesTruncated: false,
};
