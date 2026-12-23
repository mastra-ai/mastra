import type {
  AggregateTracesResponse,
  GetObservabilityCapabilitiesResponse,
  GetScoresScorers_Response,
  GetTraceQueryFieldsResponse,
  MastraClient,
  TraceQueryKeysetTraceResponse,
  TraceQueryResponse,
} from '@mastra/client-js';
import type { ListScoresResponse } from '@mastra/core/evals';
import { SpanType } from '@mastra/core/observability';
import { TraceStatus } from '@mastra/core/storage';

type GetTraceResponse = Awaited<ReturnType<MastraClient['getTrace']>>;
type ListFeedbackResponse = Awaited<ReturnType<MastraClient['listFeedback']>>;
type MetricBreakdownResponse = Awaited<ReturnType<MastraClient['getMetricBreakdown']>>;
type GetSpanResponse = Awaited<ReturnType<MastraClient['getSpan']>>;
type ListSpanScoresResponse = Awaited<ReturnType<MastraClient['listScoresBySpan']>>;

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
    traceQueryTimeToFirstChunk: true,
    traceQueryTimeToFirstChunkSort: true,
    traceQueryTimeToFirstToken: true,
    traceQueryTimeToFirstTokenSort: true,
    traceQueryDiscovery: true,
    traceQueryTenantScope: true,
    threadQuery: true,
    threadQueryRows: true,
    spanQuery: true,
    feedback: true,
  },
};

export const noThreadRowsCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, threadQueryRows: false },
};

export const noRootDurationCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, traceQueryRootDuration: false },
};

/** A store that records each root's outcome and stop reason and filters trace queries on them. */
export const outcomeCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, traceQueryOutcomeFields: true },
};

export const noTimeToFirstChunkCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    traceQueryTimeToFirstChunk: false,
    traceQueryTimeToFirstChunkSort: false,
  },
};

/** A store that records when each root streamed its first chunk but can't order trace queries by it. */
export const noTimeToFirstChunkSortCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, traceQueryTimeToFirstChunkSort: false },
};

export const noTimeToFirstTokenCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: {
    ...traceQueryCapabilities.capabilities,
    traceQueryTimeToFirstToken: false,
    traceQueryTimeToFirstTokenSort: false,
  },
};

/** A store that records when each root's model produced its first token but can't order trace queries by it. */
export const noTimeToFirstTokenSortCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, traceQueryTimeToFirstTokenSort: false },
};

export const noSpanQueryCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, spanQuery: false },
};

export const noDeltaPollingCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, deltaPolling: false },
};

/** A store that answers `aggregateTraces()` next to the trace query API. */
export const traceAggregateCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, traceAggregate: true },
};

export const traceTokenSearchCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceAggregateCapabilities,
  capabilities: {
    ...traceAggregateCapabilities.capabilities,
    traceQueryTokenSearch: true,
    traceAggregateTokenSearch: true,
  },
};

const HOUR = 60 * 60 * 1000;

const hourBefore = (timeRange: { to: string }, hoursAgo: number) =>
  new Date((Math.floor(Date.parse(timeRange.to) / HOUR) - hoursAgo) * HOUR).toISOString();

/** Two hourly buckets near the end of the window: 5 traces (1 failed), then 3 traces (1 failed). */
export function traceCountsAggregate(timeRange: { to: string }): AggregateTracesResponse {
  return {
    rows: [
      { bucket: hourBefore(timeRange, 3), measures: { count: 5, errorCount: 1 } },
      { bucket: hourBefore(timeRange, 2), measures: { count: 3, errorCount: 1 } },
    ],
    truncated: false,
  };
}

export const traceAggregateError = { error: 'Trace aggregation failed' };

export const emptyTraceQueryFields: GetTraceQueryFieldsResponse = {
  canonicalFields: [],
  observedFields: [],
  observedFieldsTruncated: false,
};

const weatherTrace: TraceQueryKeysetTraceResponse['traces'][number] = {
  traceId: 'trace-weather',
  rootSpanId: 'span-weather',
  name: 'weather-agent',
  createdAt: '2026-09-15T12:00:00.000Z',
  startedAt: '2026-09-15T12:00:00.000Z',
  endedAt: '2026-09-15T12:00:01.000Z',
  status: 'success',
  entityId: 'weather-agent',
  entityName: 'Weather Agent',
  entityType: 'agent',
  environment: null,
  parentSpanId: null,
  metadata: null,
  inputPreview: 'What is the weather in Paris?',
  threadId: null,
  resourceId: null,
};

export const twoTracesPage: TraceQueryKeysetTraceResponse = {
  traces: [
    weatherTrace,
    {
      ...weatherTrace,
      traceId: 'trace-booking',
      rootSpanId: 'span-booking',
      startedAt: '2026-09-15T11:00:00.000Z',
      createdAt: '2026-09-15T11:00:00.000Z',
      inputPreview: 'Book a table for two',
    },
  ],
  page: { next: null },
};

/** One root stopped by a step limit, one from a store or SDK that recorded no outcome. */
export const outcomeTracesPage: TraceQueryKeysetTraceResponse = {
  traces: [
    { ...weatherTrace, outcome: 'limit', stopReason: 'max_steps', stopReasonContext: { maxSteps: 5 } },
    { ...twoTracesPage.traces[1], status: 'error', outcome: null, stopReason: null, stopReasonContext: null },
  ],
  page: { next: null },
};

/** One root that streamed its first chunk after 412ms and its first token after 538ms, one that never streamed. */
export const streamedTracesPage: TraceQueryKeysetTraceResponse = {
  traces: [
    { ...weatherTrace, timeToFirstChunkMs: 412, timeToFirstTokenMs: 538 },
    { ...twoTracesPage.traces[1], timeToFirstChunkMs: null, timeToFirstTokenMs: null },
  ],
  page: { next: null },
};

export const emptyTracesPage: TraceQueryKeysetTraceResponse = { traces: [], page: { next: null } };

/** The weather root's first chunk came 400ms in, from an inference that had started 150ms before it. */
export const firstChunkTracesPage: TraceQueryKeysetTraceResponse = {
  traces: [{ ...weatherTrace, timeToFirstChunkMs: 400, timeToFirstTokenMs: 150 }],
  page: { next: null },
};

export const workflowTracesPage: TraceQueryKeysetTraceResponse = {
  traces: [{ ...weatherTrace, name: 'weather-workflow', entityId: 'weather-workflow', entityType: 'workflow_run' }],
  page: { next: null },
};

/** A delta poll with nothing new since the cursor. */
export const idleDeltaBatch: Extract<TraceQueryResponse, { delta: unknown }> = {
  traces: [],
  delta: { limit: 100, hasMore: false },
  deltaCursor: 'delta-cursor-idle',
};

export const emptyLightTraces: Awaited<ReturnType<MastraClient['listTracesLight']>> = {
  spans: [],
  pagination: { total: 0, page: 0, perPage: 25, hasMore: false },
};

export const weatherTraceSpans: GetTraceResponse = {
  traceId: 'trace-weather',
  spans: [
    {
      traceId: 'trace-weather',
      spanId: 'span-weather',
      parentSpanId: null,
      name: 'weather-agent',
      spanType: SpanType.AGENT_RUN,
      isEvent: false,
      startedAt: new Date('2026-09-15T12:00:00.000Z'),
      endedAt: new Date('2026-09-15T12:00:01.000Z'),
      createdAt: new Date('2026-09-15T12:00:00.000Z'),
      updatedAt: null,
      status: TraceStatus.SUCCESS,
    },
  ],
};

export const weatherRootSpan: GetSpanResponse = { span: weatherTraceSpans.spans[0] };

/** The weather trace before any of its spans is known, as a host that pages them in starts out. */
export const weatherTraceWithoutSpans: GetTraceResponse = { traceId: 'trace-weather', spans: [] };

/** A tool call of the weather trace that the loaded spans do not hold (e.g. it sits on a later page). */
export const weatherToolSpan: GetSpanResponse = {
  span: {
    traceId: 'trace-weather',
    spanId: 'span-weather-tool',
    parentSpanId: 'span-weather',
    name: 'get-weather',
    spanType: SpanType.TOOL_CALL,
    isEvent: false,
    startedAt: new Date('2026-09-15T12:00:00.200Z'),
    endedAt: new Date('2026-09-15T12:00:00.600Z'),
    createdAt: new Date('2026-09-15T12:00:00.200Z'),
    updatedAt: null,
    status: TraceStatus.SUCCESS,
  },
};

export const weatherTraceUsage: MetricBreakdownResponse = {
  groups: [
    {
      dimensions: { traceId: 'trace-weather', name: 'mastra_model_total_input_tokens' },
      value: 1234,
      estimatedCost: 0.001,
      costUnit: 'usd',
    },
  ],
};

export const emptyScores: ListScoresResponse = {
  scores: [],
  pagination: { total: 0, page: 0, perPage: 10, hasMore: false },
};

/** One score on the weather trace's root span, as `listScoresBySpan` returns it. */
export const weatherRootScores: ListSpanScoresResponse = {
  scores: [
    {
      id: 'score-weather',
      scorerId: 'answer-relevancy',
      entityId: 'weather-agent',
      runId: 'run-weather',
      score: 0.8,
      scorer: { name: 'Answer relevancy' },
      source: 'LIVE',
      entity: {},
      traceId: 'trace-weather',
      spanId: 'span-weather',
      createdAt: '2026-08-30T12:00:02.000Z',
      updatedAt: null,
    },
  ],
  pagination: { total: 1, page: 0, perPage: 10, hasMore: false },
};

export const emptyFeedback: ListFeedbackResponse = {
  feedback: [],
  pagination: { total: 0, page: 0, perPage: 10, hasMore: false },
};

export const emptyScorers: GetScoresScorers_Response = {};
export const emptyEntityNames: Awaited<ReturnType<MastraClient['getEntityNames']>> = { names: [] };
export const emptyEnvironments: Awaited<ReturnType<MastraClient['getEnvironments']>> = { environments: [] };
export const emptyDatasets: Awaited<ReturnType<MastraClient['listDatasets']>> = {
  datasets: [],
  pagination: { total: 0, page: 0, perPage: 100, hasMore: false },
};

const [weatherRoot] = weatherTraceSpans.spans;

/** The weather trace as one turn of the `weather-thread` memory thread. */
export const weatherThreadTraceSpans: GetTraceResponse = {
  ...weatherTraceSpans,
  spans: weatherTraceSpans.spans.map(span =>
    span.parentSpanId == null ? { ...span, threadId: 'weather-thread' } : span,
  ),
};

/** The traces of `weather-thread`: the weather turn and an earlier one, so the thread holds more than this trace. */
export const weatherThreadLightTraces: Awaited<ReturnType<MastraClient['listTracesLight']>> = {
  spans: weatherRoot
    ? [
        { ...weatherRoot, threadId: 'weather-thread' },
        { ...weatherRoot, traceId: 'trace-earlier', spanId: 'span-earlier', threadId: 'weather-thread' },
      ]
    : [],
  pagination: { total: 2, page: 0, perPage: 25, hasMore: false },
};
