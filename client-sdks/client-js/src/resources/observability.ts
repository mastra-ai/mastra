import { v4 as uuid } from '@lukeed/uuid';
import type { SpanType } from '@mastra/core/observability';
import type {
  QueryThreadsInput,
  QueryThreadsResult,
  ThreadQueryRequest,
  ThreadQueryResponse,
  SpanQueryRequest,
  SpanQueryResponse,
  TraceQueryPredicate,
} from '@mastra/core/storage';
import type {
  GetScoreResponse,
  GetFeedbackResponse,
  ClientOptions,
  GetObservabilityCapabilitiesResponse,
  ListFeedbackResponse,
} from '../types';
import { toQueryParams } from '../utils';
import { BaseResource } from './base';
import type {
  TraceRecord,
  GetTracePageArgs,
  TracePageResponse,
  GetTraceLightResponse,
  GetSpanResponse,
  ListTracesArgs,
  ListTracesResponse,
  ListTracesLightResponse,
  TraceQueryRequest,
  TraceQueryResponse,
  TraceQueryTraceResponse,
  TraceQueryKeysetTraceResponse,
  TraceQueryGroupResponse,
  AggregateTracesArgs,
  AggregateTracesResponse,
  AggregateSpansArgs,
  AggregateAnnotationsArgs,
  AggregateAnnotationsResponse,
  AggregateSpansResponse,
  GetTraceQueryFieldsArgs,
  GetTraceQueryFieldsResponse,
  GetTraceQueryValuesArgs,
  GetTraceQueryValuesResponse,
  ListBranchesArgs,
  ListBranchesResponse,
  GetBranchArgs,
  GetBranchResponse,
  SpanIds,
  PaginationArgs,
  SpanRecord,
  PaginationInfo,
  ScoreTracesRequest,
  ScoreTracesResponse,
  DeleteTracesRequest,
  DeleteTracesResponse,
  ListScoresResponse,
  GetTraceScoreResponse,
  Trajectory,
  ListLogsArgs,
  ListLogsResponse,
  ListScoresArgs,
  ListScoresResponseNew,
  CreateScoreBody,
  CreateScoreResponse,
  DeleteScoresArgs,
  DeleteScoresResponse,
  GetScoreAggregateArgs,
  GetScoreAggregateResponse,
  GetScoreBreakdownArgs,
  GetScoreBreakdownResponse,
  GetScoreTimeSeriesArgs,
  GetScoreTimeSeriesResponse,
  GetScorePercentilesArgs,
  GetScorePercentilesResponse,
  ListFeedbackArgs,
  CreateFeedbackBody,
  ReplaceFeedbackBody,
  CreateFeedbackResponse,
  DeleteFeedbackArgs,
  DeleteFeedbackResponse,
  UpdateFeedbackReviewStatusArgs,
  FeedbackRecord,
  GetFeedbackAggregateArgs,
  GetFeedbackAggregateResponse,
  GetFeedbackBreakdownArgs,
  GetFeedbackBreakdownResponse,
  GetFeedbackTimeSeriesArgs,
  GetFeedbackTimeSeriesResponse,
  GetFeedbackPercentilesArgs,
  GetFeedbackPercentilesResponse,
  GetMetricAggregateArgs,
  GetMetricAggregateResponse,
  GetMetricBreakdownArgs,
  GetMetricBreakdownResponse,
  GetMetricTimeSeriesArgs,
  GetMetricTimeSeriesResponse,
  GetMetricPercentilesArgs,
  GetMetricPercentilesResponse,
  GetMetricNamesArgs,
  GetMetricNamesResponse,
  GetMetricLabelKeysArgs,
  GetMetricLabelKeysResponse,
  GetMetricLabelValuesArgs,
  GetMetricLabelValuesResponse,
  GetEntityTypesResponse,
  GetEntityNamesArgs,
  GetEntityNamesResponse,
  GetServiceNamesResponse,
  GetEnvironmentsResponse,
  GetTagsArgs,
  GetTagsResponse,
} from './observability-route-types.js';
import { writeSignal } from './signal-writes';
import type { SignalWriteOptions } from './signal-writes';

// ============================================================================
// Legacy Types (for backward compatibility with main branch API)
// ============================================================================

/**
 * Legacy pagination arguments from main branch.
 * @deprecated Use ListTracesArgs instead with the new listTraces() method.
 */
export interface LegacyPaginationArgs {
  dateRange?: {
    start?: Date;
    end?: Date;
  };
  page?: number;
  perPage?: number;
}

/**
 * Legacy traces query parameters from main branch.
 * @deprecated Use ListTracesArgs instead with the new listTraces() method.
 */
export interface LegacyTracesPaginatedArg {
  filters?: {
    name?: string;
    spanType?: SpanType;
    entityId?: string;
    entityType?: 'agent' | 'workflow';
  };
  pagination?: LegacyPaginationArgs;
}

/**
 * Legacy response type from main branch.
 * @deprecated Use ListTracesResponse instead.
 */
export interface LegacyGetTracesResponse {
  spans: SpanRecord[];
  pagination: PaginationInfo;
}

export type ListScoresBySpanParams = SpanIds & PaginationArgs;
export type ListScoresByTraceParams = Pick<SpanIds, 'traceId'> & PaginationArgs;
export type GetTraceScoreParams = Pick<SpanIds, 'traceId'> & { scoreId: string };

type QueryTracesBaseInput = Omit<
  TraceQueryRequest,
  'group' | 'where' | 'page' | 'pagination' | 'mode' | 'after' | 'limit'
> & {
  where?: TraceQueryPredicate;
};

export type QueryTracesKeysetInput = QueryTracesBaseInput & {
  group?: never;
  page?: TraceQueryRequest['page'];
  pagination?: never;
  mode?: never;
  after?: never;
  limit?: never;
};

export type QueryTracesPaginatedInput = QueryTracesBaseInput & {
  group?: never;
  page?: never;
  pagination: NonNullable<TraceQueryRequest['pagination']>;
  mode?: never;
  after?: never;
  limit?: never;
};

export type QueryTracesDeltaInput = Omit<QueryTracesBaseInput, 'orderBy'> & {
  group?: never;
  mode: 'delta';
  after?: string;
  limit?: number;
  page?: never;
  pagination?: never;
  orderBy?: never;
};

export type QueryTracesGroupedInput = QueryTracesBaseInput & {
  /**
   * @deprecated Use `queryTraceThreads()` instead. Grouped trace queries remain supported until the next major release.
   */
  group: NonNullable<TraceQueryRequest['group']>;
  page?: TraceQueryRequest['page'];
  pagination?: never;
  mode?: never;
  after?: never;
  limit?: never;
  orderBy?: never;
};

export type QueryTracesUngroupedInput = QueryTracesKeysetInput | QueryTracesPaginatedInput | QueryTracesDeltaInput;
export type QueryTracesInput = QueryTracesUngroupedInput | QueryTracesGroupedInput;
export type QueryTraceThreadsInput = ThreadQueryRequest | QueryThreadsInput;
export type QueryTraceThreadsResult<T extends QueryTraceThreadsInput = ThreadQueryRequest> = T extends {
  timeRange: unknown;
}
  ? ThreadQueryResponse
  : QueryThreadsResult;
export type QuerySpansInput = SpanQueryRequest;
export type QuerySpansResult = SpanQueryResponse;

// ============================================================================
// Observability Resource
// ============================================================================

/** Client resource for interacting with the Mastra observability API (traces, logs, scores, feedback, and metrics). */
export class Observability extends BaseResource {
  constructor(options: ClientOptions) {
    super(options);
  }

  // --------------------------------------------------------------------------
  // Traces
  // --------------------------------------------------------------------------

  /**
   * Retrieves a specific trace by ID
   * @param traceId - ID of the trace to retrieve
   * @returns Promise containing the trace with all its spans
   */
  getTrace(traceId: string): Promise<TraceRecord> {
    return this.request(`/observability/traces/${traceId}`);
  }

  /**
   * Retrieves a bounded trace page from Platform. OSS servers do not serve this endpoint.
   * Check `capabilities.tracePage` before calling.
   * @experimental This Platform integration may change or be removed.
   */
  getTracePage(request: GetTracePageArgs): Promise<TracePageResponse> {
    const { traceId, ...body } = request;
    return this.request(`/observability/traces/${encodeURIComponent(traceId)}/page`, {
      method: 'POST',
      body,
      retries: this.readRetries(),
    });
  }

  /**
   * Retrieves a lightweight trace by ID (timeline fields only).
   * Excludes heavy fields (input, output, attributes, metadata, tags, links)
   * for ~97% payload reduction compared to getTrace.
   *
   * @param traceId - ID of the trace to retrieve
   * @returns Promise containing the trace with lightweight spans
   */
  getTraceLight(traceId: string): Promise<GetTraceLightResponse> {
    return this.request(`/observability/traces/${traceId}/light`);
  }

  /**
   * Retrieves a single span with full details by trace ID and span ID.
   *
   * @param traceId - ID of the trace containing the span
   * @param spanId - ID of the span to retrieve
   * @returns Promise containing the full span record
   */
  getSpan(traceId: string, spanId: string): Promise<GetSpanResponse> {
    return this.request(`/observability/traces/${traceId}/spans/${spanId}`);
  }

  /**
   * Extracts a structured trajectory from a trace's spans.
   *
   * @param traceId - ID of the trace to extract trajectory from
   * @returns Promise containing the trajectory with ordered steps
   */
  getTraceTrajectory(traceId: string): Promise<Trajectory> {
    return this.request(`/observability/traces/${traceId}/trajectory`);
  }

  /**
   * Retrieves paginated list of traces with optional filtering.
   * This is the legacy API preserved for backward compatibility.
   *
   * @param params - Parameters for pagination and filtering (legacy format)
   * @returns Promise containing paginated traces and pagination info
   * @deprecated Use {@link listTraces} instead for new features like ordering and more filters.
   */
  getTraces(params: LegacyTracesPaginatedArg): Promise<LegacyGetTracesResponse> {
    const { pagination, filters } = params;
    const { page, perPage, dateRange } = pagination || {};
    const { name, spanType, entityId, entityType } = filters || {};
    const searchParams = new URLSearchParams();

    if (page !== undefined) {
      searchParams.set('page', String(page));
    }
    if (perPage !== undefined) {
      searchParams.set('perPage', String(perPage));
    }
    if (name) {
      searchParams.set('name', name);
    }
    if (spanType !== undefined) {
      searchParams.set('spanType', String(spanType));
    }
    if (entityId && entityType) {
      searchParams.set('entityId', entityId);
      searchParams.set('entityType', entityType);
    }

    if (dateRange) {
      const dateRangeStr = JSON.stringify({
        start: dateRange.start instanceof Date ? dateRange.start.toISOString() : dateRange.start,
        end: dateRange.end instanceof Date ? dateRange.end.toISOString() : dateRange.end,
      });
      searchParams.set('dateRange', dateRangeStr);
    }

    const queryString = searchParams.toString();
    return this.request(`/observability/traces${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Retrieves paginated list of traces with optional filtering and sorting.
   * This is the new API with improved filtering options.
   *
   * @param params - Parameters for pagination, filtering, and ordering
   * @returns Promise containing paginated traces and pagination info
   */
  listTraces(params: ListTracesArgs = {}): Promise<ListTracesResponse> {
    const queryString = toQueryParams(params, ['filters', 'pagination', 'orderBy']);
    return this.request(`/observability/traces${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Queries completed logical traces using recursive trace and related-record predicates.
   *
   * Grouped results remain supported but are deprecated. Use `queryTraceThreads()` to retrieve thread identities.
   *
   * @param params - Advanced trace query, including its required time range
   * @returns Matching lightweight traces
   */
  queryTraces(params: QueryTracesGroupedInput): Promise<TraceQueryGroupResponse>;
  queryTraces(params: QueryTracesDeltaInput): Promise<Extract<TraceQueryResponse, { delta: unknown }>>;
  queryTraces(params: QueryTracesPaginatedInput): Promise<Extract<TraceQueryResponse, { pagination: unknown }>>;
  queryTraces(params: QueryTracesKeysetInput): Promise<TraceQueryKeysetTraceResponse>;
  queryTraces(params: QueryTracesInput): Promise<TraceQueryResponse>;
  queryTraces(params: QueryTracesInput): Promise<TraceQueryResponse> {
    return this.request('/observability/traces/query', { method: 'POST', body: params });
  }

  /**
   * Groups and measures the traces selected by a time range and optional trace-query predicate.
   * Check `capabilities.traceAggregate` from `getObservabilityCapabilities()` first; servers without it return 404 or 501.
   */
  aggregateTraces(params: AggregateTracesArgs, options?: { signal?: AbortSignal }): Promise<AggregateTracesResponse> {
    return this.request('/observability/traces/aggregate', {
      method: 'POST',
      body: params,
      retries: this.readRetries(),
      signal: options?.signal,
    });
  }

  /**
   * Groups and measures individual completed spans selected by a time range and optional span-query predicate.
   * Token and cost measures count usage recorded on each span itself. Check `capabilities.spanAggregate` from
   * `getObservabilityCapabilities()` first; servers without it return 404 or 501.
   */
  aggregateSpans(params: AggregateSpansArgs): Promise<AggregateSpansResponse> {
    return this.request('/observability/spans/aggregate', {
      method: 'POST',
      body: params,
      retries: this.readRetries(),
    });
  }

  /**
   * Groups and measures annotations in a time range, optionally only those on traces `traceWhere` selects.
   * Check `capabilities.annotationAggregate` from `getObservabilityCapabilities()` first; servers without it
   * return 404.
   */
  aggregateAnnotations(params: AggregateAnnotationsArgs): Promise<AggregateAnnotationsResponse> {
    return this.request('/observability/annotations/aggregate', {
      method: 'POST',
      body: params,
      retries: this.readRetries(),
    });
  }

  /** Returns canonical and observed fields available to the advanced trace-query grammar. */
  getTraceQueryFields(
    params: GetTraceQueryFieldsArgs,
    options?: { signal?: AbortSignal },
  ): Promise<GetTraceQueryFieldsResponse> {
    return this.request('/observability/traces/query/fields', {
      method: 'POST',
      body: params,
      retries: 0,
      signal: options?.signal,
    });
  }

  /** Returns bounded string suggestions for one eligible trace-query field. */
  getTraceQueryValues(
    params: GetTraceQueryValuesArgs,
    options?: { signal?: AbortSignal },
  ): Promise<GetTraceQueryValuesResponse> {
    return this.request('/observability/traces/query/values', {
      method: 'POST',
      body: params,
      retries: 0,
      signal: options?.signal,
    });
  }

  /**
   * Queries full-history thread rows using a trace or thread activity window.
   *
   * @param params - Thread query with its qualification window, filters and pagination
   * @returns Matching thread rows. Legacy requests retain their identity-only response.
   */
  queryTraceThreads<T extends QueryTraceThreadsInput>(params: T): Promise<QueryTraceThreadsResult<T>> {
    return this.request('/observability/threads/query', { method: 'POST', body: params, retries: this.readRetries() });
  }

  /**
   * Queries completed spans using a span predicate, returning one row per matching span.
   *
   * @param params - Span query, including its required time range
   * @returns Matching span rows with model/provider fields and input/output/error previews
   */
  querySpans(params: QuerySpansInput): Promise<QuerySpansResult> {
    return this.request('/observability/spans/query', { method: 'POST', body: params, retries: this.readRetries() });
  }

  /**
   * Retrieves paginated list of traces carrying only the fields a trace list renders.
   *
   * Same filtering, ordering and delta-polling contract as {@link listTraces}, but rows
   * omit the `attributes`/`input`/`output` blobs and carry a short `inputPreview`
   * instead. Prefer this for list views and fetch the full record on selection.
   *
   * @param params - Parameters for pagination, filtering, and ordering
   * @returns Promise containing paginated lightweight traces and pagination info
   */
  listTracesLight(params: ListTracesArgs = {}): Promise<ListTracesLightResponse> {
    const queryString = toQueryParams(params, ['filters', 'pagination', 'orderBy']);
    return this.request(`/observability/traces/light${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Retrieves a paginated list of trace branches with optional filtering and sorting.
   *
   * Each row is a single branch-anchor span (e.g., AGENT_RUN, WORKFLOW_RUN, TOOL_CALL),
   * including ones nested under a different root entity. Use this to list every run of
   * a given agent/workflow/tool regardless of how it was triggered. Pairs with
   * {@link getBranch} to expand a single branch into its subtree.
   *
   * @param params - Parameters for pagination, filtering, and ordering
   * @returns Promise containing paginated branch-anchor spans and pagination info
   */
  listBranches(params: ListBranchesArgs = {}): Promise<ListBranchesResponse> {
    const queryString = toQueryParams(params, ['filters', 'pagination', 'orderBy']);
    return this.request(`/observability/branches${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Retrieves the subtree of spans rooted at a given span.
   *
   * @param params - Parameters containing trace ID, span ID, and optional depth.
   *   When `depth` is omitted the full descendant subtree is returned; with a finite
   *   `depth` only that many levels below the anchor are returned (depth: 0 → only the
   *   anchor span; depth: 1 → anchor plus immediate children; etc).
   * @returns Promise containing the branch (anchor span plus descendants)
   */
  getBranch(params: GetBranchArgs): Promise<GetBranchResponse> {
    const { traceId, spanId, depth } = params;
    const queryString = depth !== undefined ? `?depth=${depth}` : '';
    return this.request(
      `/observability/traces/${encodeURIComponent(traceId)}/branches/${encodeURIComponent(spanId)}${queryString}`,
    );
  }

  /**
   * Retrieves scores by trace ID and span ID
   * @param params - Parameters containing trace ID, span ID, and pagination options
   * @returns Promise containing scores and pagination info
   */
  listScoresBySpan(params: ListScoresBySpanParams): Promise<ListScoresResponse> {
    const { traceId, spanId, ...pagination } = params;
    const queryString = toQueryParams(pagination);
    return this.request(
      `/observability/traces/${encodeURIComponent(traceId)}/${encodeURIComponent(spanId)}/scores${queryString ? `?${queryString}` : ''}`,
    );
  }

  /**
   * Retrieves a trace's scores, whichever of its spans they were saved on
   * @param params - Parameters containing trace ID and pagination options
   * @returns Promise containing scores and pagination info
   */
  listScoresByTrace(params: ListScoresByTraceParams): Promise<ListScoresResponse> {
    const { traceId, ...pagination } = params;
    const queryString = toQueryParams(pagination);
    return this.request(
      `/observability/traces/${encodeURIComponent(traceId)}/scores${queryString ? `?${queryString}` : ''}`,
    );
  }

  /**
   * Retrieves one of a trace's scores by ID, whichever of its spans it was saved on.
   * @returns Promise containing the score, `null` when the trace has no score with that ID
   */
  getTraceScore({ traceId, scoreId }: GetTraceScoreParams): Promise<GetTraceScoreResponse> {
    return this.request(`/observability/traces/${encodeURIComponent(traceId)}/scores/${encodeURIComponent(scoreId)}`);
  }

  /**
   * Scores one or more traces using a specified scorer.
   * @param params - Scorer name and targets to score
   * @returns Promise containing the scoring status
   */
  score(params: ScoreTracesRequest): Promise<ScoreTracesResponse> {
    return this.request(`/observability/traces/score`, {
      method: 'POST',
      body: { ...params },
    });
  }

  /**
   * Deletes traces by ID, cascading to all associated data: spans, trace
   * roots/branches, and signal events (scores, feedback, metrics, logs) that
   * reference the deleted traces. Signals without a trace ID are untouched.
   * On ClickHouse-backed stores, reads may briefly return deleted rows until
   * the lightweight delete is fully applied.
   * @param params - IDs of the traces to delete
   * @returns `{ success: true }` after OSS deletion, or `{ accepted: true }`
   * when a supporting Platform backend queues cleanup. Acceptance does not
   * mean records have disappeared from reads.
   */
  deleteTraces(params: DeleteTracesRequest): Promise<DeleteTracesResponse> {
    return this.request(`/observability/traces/delete`, {
      method: 'POST',
      body: params,
    });
  }

  // --------------------------------------------------------------------------
  // Logs
  // --------------------------------------------------------------------------

  /**
   * Retrieves a paginated list of logs with optional filtering and sorting.
   */
  listLogs(params: ListLogsArgs = {}): Promise<ListLogsResponse> {
    const queryString = toQueryParams(params, ['filters', 'pagination', 'orderBy']);
    return this.request(`/observability/logs${queryString ? `?${queryString}` : ''}`);
  }

  // --------------------------------------------------------------------------
  // Scores (observability storage)
  // --------------------------------------------------------------------------

  /** Retrieves one score by ID; the response contains null when it is missing. */
  getScore(id: string): Promise<GetScoreResponse> {
    return this.request(`/observability/scores/${encodeURIComponent(id)}`);
  }

  /**
   * Retrieves a paginated list of scores with optional filtering and sorting.
   */
  listScores(params: ListScoresArgs = {}): Promise<ListScoresResponseNew> {
    const queryString = toQueryParams(params, ['filters', 'pagination', 'orderBy']);
    return this.request(`/observability/scores${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Creates a single score record in the observability store.
   * Missing IDs and timestamps are generated once, before retries.
   */
  createScore(params: CreateScoreBody, options?: SignalWriteOptions): Promise<CreateScoreResponse> {
    const body = {
      ...params,
      ...(params?.score && {
        score: {
          ...params.score,
          scoreId: params.score.scoreId ?? uuid(),
          timestamp: params.score.timestamp ?? new Date().toISOString(),
        },
      }),
    };
    return writeSignal(this, '/observability/scores', 'POST', body, options);
  }

  /**
   * Deletes score records by scoreId, optionally scoped to a tenant.
   * Idempotent: deleting missing ids succeeds. Depending on the storage
   * backend (e.g. ClickHouse), deletion may be eventually consistent.
   * A supporting Platform backend returns `{ accepted: true }` after queueing
   * cleanup; OSS returns `{ success: boolean }` after deletion.
   */
  deleteScores(params: DeleteScoresArgs): Promise<DeleteScoresResponse> {
    return this.request(`/observability/scores`, {
      method: 'DELETE',
      body: params,
    });
  }

  /**
   * Returns an aggregated score value with optional period-over-period comparison.
   */
  getScoreAggregate(params: GetScoreAggregateArgs): Promise<GetScoreAggregateResponse> {
    return this.request(`/observability/scores/aggregate`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns score values grouped by specified dimensions.
   */
  getScoreBreakdown(params: GetScoreBreakdownArgs): Promise<GetScoreBreakdownResponse> {
    return this.request(`/observability/scores/breakdown`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns score values bucketed by time interval with optional grouping.
   */
  getScoreTimeSeries(params: GetScoreTimeSeriesArgs): Promise<GetScoreTimeSeriesResponse> {
    return this.request(`/observability/scores/timeseries`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns percentile values for scores bucketed by time interval.
   */
  getScorePercentiles(params: GetScorePercentilesArgs): Promise<GetScorePercentilesResponse> {
    return this.request(`/observability/scores/percentiles`, {
      method: 'POST',
      body: params,
    });
  }

  // --------------------------------------------------------------------------
  // Feedback
  // --------------------------------------------------------------------------

  /** Retrieves one feedback by ID; the response contains null when it is missing. */
  getFeedback(id: string): Promise<GetFeedbackResponse> {
    return this.request(`/observability/feedback/${encodeURIComponent(id)}`);
  }

  /**
   * Retrieves a paginated list of feedback with optional filtering and sorting.
   */
  listFeedback(params: ListFeedbackArgs = {}): Promise<ListFeedbackResponse> {
    const queryString = toQueryParams(params, ['filters', 'pagination', 'orderBy']);
    return this.request(`/observability/feedback${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Creates a single feedback record in the observability store.
   * Missing IDs and timestamps are generated once, before retries.
   */
  createFeedback(params: CreateFeedbackBody, options?: SignalWriteOptions): Promise<CreateFeedbackResponse> {
    const body = {
      ...params,
      ...(params?.feedback && {
        feedback: {
          ...params.feedback,
          feedbackId: params.feedback.feedbackId ?? uuid(),
          timestamp: params.feedback.timestamp ?? new Date().toISOString(),
        },
      }),
    };
    return writeSignal(this, '/observability/feedback', 'POST', body, options);
  }

  /** Replaces Platform feedback using its original identity and timestamp. Each accepted PUT retry is a new replacement. */
  replaceFeedback(params: ReplaceFeedbackBody, options?: SignalWriteOptions): Promise<CreateFeedbackResponse> {
    return writeSignal(
      this,
      `/observability/feedback/${encodeURIComponent(params.feedback.feedbackId)}`,
      'PUT',
      params,
      options,
    );
  }

  /** Updates a feedback record's review workflow status. */
  updateFeedbackReviewStatus(params: UpdateFeedbackReviewStatusArgs): Promise<FeedbackRecord> {
    return this.request(`/observability/feedback/${encodeURIComponent(params.feedbackId)}/review-status`, {
      method: 'PATCH',
      body: { reviewStatus: params.reviewStatus },
    });
  }

  /**
   * Deletes feedback records by feedbackId, optionally scoped to a tenant.
   * Idempotent: deleting missing ids succeeds. Depending on the storage
   * backend (e.g. ClickHouse), deletion may be eventually consistent.
   * A supporting Platform backend returns `{ accepted: true }` after queueing
   * cleanup; OSS returns `{ success: boolean }` after deletion.
   */
  deleteFeedback(params: DeleteFeedbackArgs): Promise<DeleteFeedbackResponse> {
    return this.request(`/observability/feedback`, {
      method: 'DELETE',
      body: params,
    });
  }

  /**
   * Returns an aggregated feedback value with optional period-over-period comparison.
   */
  getFeedbackAggregate(params: GetFeedbackAggregateArgs): Promise<GetFeedbackAggregateResponse> {
    return this.request(`/observability/feedback/aggregate`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns feedback values grouped by specified dimensions.
   */
  getFeedbackBreakdown(params: GetFeedbackBreakdownArgs): Promise<GetFeedbackBreakdownResponse> {
    return this.request(`/observability/feedback/breakdown`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns feedback values bucketed by time interval with optional grouping.
   */
  getFeedbackTimeSeries(params: GetFeedbackTimeSeriesArgs): Promise<GetFeedbackTimeSeriesResponse> {
    return this.request(`/observability/feedback/timeseries`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns percentile values for feedback bucketed by time interval.
   */
  getFeedbackPercentiles(params: GetFeedbackPercentilesArgs): Promise<GetFeedbackPercentilesResponse> {
    return this.request(`/observability/feedback/percentiles`, {
      method: 'POST',
      body: params,
    });
  }

  // --------------------------------------------------------------------------
  // Metrics OLAP
  // --------------------------------------------------------------------------

  /**
   * Returns an aggregated metric value with optional period-over-period comparison.
   */
  getMetricAggregate(params: GetMetricAggregateArgs): Promise<GetMetricAggregateResponse> {
    return this.request(`/observability/metrics/aggregate`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns metric values grouped by specified dimensions.
   */
  getMetricBreakdown(params: GetMetricBreakdownArgs): Promise<GetMetricBreakdownResponse> {
    return this.request(`/observability/metrics/breakdown`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns metric values bucketed by time interval with optional grouping.
   */
  getMetricTimeSeries(params: GetMetricTimeSeriesArgs): Promise<GetMetricTimeSeriesResponse> {
    return this.request(`/observability/metrics/timeseries`, {
      method: 'POST',
      body: params,
    });
  }

  /**
   * Returns percentile values for a metric bucketed by time interval.
   */
  getMetricPercentiles(params: GetMetricPercentilesArgs): Promise<GetMetricPercentilesResponse> {
    return this.request(`/observability/metrics/percentiles`, {
      method: 'POST',
      body: params,
    });
  }

  // --------------------------------------------------------------------------
  // Discovery
  // --------------------------------------------------------------------------

  /**
   * Returns distinct metric names with optional prefix filtering.
   */
  getMetricNames(params: GetMetricNamesArgs = {}): Promise<GetMetricNamesResponse> {
    const queryString = toQueryParams(params);
    return this.request(`/observability/discovery/metric-names${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Returns distinct label keys for a given metric.
   */
  getMetricLabelKeys(params: GetMetricLabelKeysArgs): Promise<GetMetricLabelKeysResponse> {
    const queryString = toQueryParams(params);
    return this.request(`/observability/discovery/metric-label-keys${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Returns distinct values for a given metric label key.
   */
  getMetricLabelValues(params: GetMetricLabelValuesArgs): Promise<GetMetricLabelValuesResponse> {
    const queryString = toQueryParams(params);
    return this.request(`/observability/discovery/metric-label-values${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Returns distinct entity types from observability data.
   */
  getEntityTypes(): Promise<GetEntityTypesResponse> {
    return this.request(`/observability/discovery/entity-types`);
  }

  /**
   * Returns distinct entity names with optional type filtering.
   */
  getEntityNames(params: GetEntityNamesArgs = {}): Promise<GetEntityNamesResponse> {
    const queryString = toQueryParams(params);
    return this.request(`/observability/discovery/entity-names${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Returns distinct service names from observability data.
   */
  getServiceNames(): Promise<GetServiceNamesResponse> {
    return this.request(`/observability/discovery/service-names`);
  }

  /**
   * Returns distinct environments from observability data.
   */
  getEnvironments(): Promise<GetEnvironmentsResponse> {
    return this.request(`/observability/discovery/environments`);
  }

  /**
   * Returns distinct tags with optional entity type filtering.
   */
  getTags(params: GetTagsArgs = {}): Promise<GetTagsResponse> {
    const queryString = toQueryParams(params);
    return this.request(`/observability/discovery/tags${queryString ? `?${queryString}` : ''}`);
  }

  /**
   * Returns which optional observability APIs the configured observability storage supports.
   */
  getCapabilities(): Promise<GetObservabilityCapabilitiesResponse> {
    return this.request('/observability/capabilities');
  }
}
