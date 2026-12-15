import type { GetObservabilityCapabilitiesResponse, GetScoresScorers_Response, MastraClient } from '@mastra/client-js';
import type { ListScoresResponse, ScoreRowData } from '@mastra/core/evals';
import { EntityType, SpanType } from '@mastra/core/observability';
import { TraceStatus } from '@mastra/core/storage';
import { traceQueryCapabilities } from './trace-query';

type ListTracesResponse = Awaited<ReturnType<MastraClient['listTraces']>>;
type ListBranchesResponse = Awaited<ReturnType<MastraClient['listBranches']>>;
type MetricBreakdownResponse = Awaited<ReturnType<MastraClient['getMetricBreakdown']>>;
type GetTraceResponse = Awaited<ReturnType<MastraClient['getTrace']>>;
type GetBranchResponse = Awaited<ReturnType<MastraClient['getBranch']>>;
type ListFeedbackResponse = Awaited<ReturnType<MastraClient['listFeedback']>>;

export const metricsCapableCapabilities: GetObservabilityCapabilitiesResponse = traceQueryCapabilities;

export const metricsUnavailableCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, metrics: false },
};

/** A server older than the trace scores read: it sends no `traceScores`. */
export const noTraceScoresCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, traceScores: undefined },
};

/** A server older than `GET /observability/traces/:traceId/scores/:scoreId`. */
export const noTraceScoreByIdCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceQueryCapabilities,
  capabilities: { ...traceQueryCapabilities.capabilities, traceScoreById: undefined },
};

const trace = {
  traceId: 'trace-a',
  spanId: 'span-a',
  name: 'Studio preview agent',
  spanType: SpanType.AGENT_RUN,
  entityType: EntityType.AGENT,
  isEvent: false,
  startedAt: new Date('2026-07-31T12:00:00.000Z'),
  endedAt: new Date('2026-07-31T12:00:01.000Z'),
  createdAt: new Date('2026-07-31T12:00:00.000Z'),
  updatedAt: null,
  status: TraceStatus.SUCCESS,
};

export const traceList: ListTracesResponse = {
  spans: [trace],
  pagination: { total: 1, page: 0, perPage: 25, hasMore: false },
};

export const traceListWithTwoTraces: ListTracesResponse = {
  spans: [trace, { ...trace, traceId: 'trace-b', spanId: 'span-b' }],
  pagination: { total: 2, page: 0, perPage: 25, hasMore: false },
};

export const branchList: ListBranchesResponse = {
  branches: [{ ...trace, parentSpanId: 'root-span' }],
  pagination: { total: 1, page: 0, perPage: 25, hasMore: false },
};

export const rootBranchList: ListBranchesResponse = {
  branches: [{ ...trace, parentSpanId: null }],
  pagination: { total: 1, page: 0, perPage: 25, hasMore: false },
};

export const traceUsageBreakdown: MetricBreakdownResponse = {
  groups: [
    {
      dimensions: { traceId: 'trace-a', name: 'mastra_model_total_input_tokens' },
      value: 100,
      estimatedCost: 0.001,
      costUnit: 'usd',
    },
  ],
};

export const traceSpans: GetTraceResponse = {
  traceId: 'trace-a',
  spans: [{ ...trace, parentSpanId: null }],
};

/** A trace whose child span carries a term only in its `input` payload, never in a name. */
export const traceSpansWithPayload: GetTraceResponse = {
  traceId: 'trace-a',
  spans: [
    { ...trace, parentSpanId: null },
    {
      ...trace,
      spanId: 'span-tool',
      parentSpanId: 'span-a',
      name: 'weather tool',
      spanType: SpanType.TOOL_CALL,
      input: { city: 'zanzibar-payload-term' },
    },
    { ...trace, spanId: 'span-llm', parentSpanId: 'span-a', name: 'llm call', spanType: SpanType.MODEL_GENERATION },
  ],
};

/** An agent trace that belongs to a memory thread: qualifies for the Messages column. */
export const threadedTraceSpans: GetTraceResponse = {
  traceId: 'trace-a',
  spans: [{ ...trace, parentSpanId: null, threadId: 'thread-1' }],
};

export const rootBranchSpans: GetBranchResponse = {
  traceId: 'trace-a',
  spans: [{ ...trace, parentSpanId: null }],
};

export const subtraceBranchSpans: GetBranchResponse = {
  traceId: 'trace-a',
  spans: [{ ...trace, parentSpanId: 'root-span' }],
};

const baseScore: ScoreRowData = {
  id: 'score-1',
  scorerId: 'relevance-scorer',
  entityId: 'agent-1',
  runId: 'run-1',
  output: { text: 'ok' },
  score: 0.4,
  scorer: { id: 'relevance-scorer', name: 'Relevance' },
  source: 'LIVE',
  entity: { id: 'agent-1' },
  traceId: 'trace-a',
  spanId: 'span-a',
  createdAt: new Date('2026-07-31T12:00:02.000Z'),
  updatedAt: null,
};

export const traceSpanScores: ListScoresResponse = {
  scores: [
    baseScore,
    { ...baseScore, id: 'score-2', score: 0.8, createdAt: new Date('2026-07-31T12:00:03.000Z') },
    // Saved on the model call inside the agent run, not on the root span: the trace's Scores popover lists it too.
    {
      ...baseScore,
      id: 'score-3',
      score: 1,
      scorer: { id: 'toxicity-scorer', name: 'Toxicity' },
      spanId: 'span-llm',
      createdAt: new Date('2026-07-31T12:00:04.000Z'),
    },
  ],
  pagination: { total: 3, page: 0, perPage: 10, hasMore: false },
};

/** The root span's scores of the same trace: all an older server lists. */
export const rootSpanScores: ListScoresResponse = {
  scores: traceSpanScores.scores.slice(0, 2),
  pagination: { total: 2, page: 0, perPage: 10, hasMore: false },
};

export const emptyTraceSpanScores: ListScoresResponse = {
  scores: [],
  pagination: { total: 0, page: 0, perPage: 10, hasMore: false },
};

/** Eleven scores on the root span: the first page holds ten, `score-11` sits alone on the second. */
export const traceSpanScoresFirstPage: ListScoresResponse = {
  scores: Array.from({ length: 10 }, (_, index) => ({ ...baseScore, id: `score-${index + 1}` })),
  pagination: { total: 11, page: 0, perPage: 10, hasMore: true },
};

export const traceSpanScoresSecondPage: ListScoresResponse = {
  scores: [{ ...baseScore, id: 'score-11' }],
  pagination: { total: 11, page: 1, perPage: 10, hasMore: false },
};

export const emptyFeedback: ListFeedbackResponse = {
  feedback: [],
  pagination: { total: 0, page: 0, perPage: 10, hasMore: false },
};

export const emptyScorers: GetScoresScorers_Response = {};
export const emptyTags: Awaited<ReturnType<MastraClient['getTags']>> = { tags: [] };
export const emptyEntityNames: Awaited<ReturnType<MastraClient['getEntityNames']>> = { names: [] };
export const emptyServiceNames: Awaited<ReturnType<MastraClient['getServiceNames']>> = { serviceNames: [] };
export const emptyEnvironments: Awaited<ReturnType<MastraClient['getEnvironments']>> = { environments: [] };
export const environmentsWithProd: Awaited<ReturnType<MastraClient['getEnvironments']>> = { environments: ['prod'] };
