import { MastraError } from '@mastra/core/error';
import { extractTrajectoryFromTrace, listScoresResponseSchema, scoreRowDataSchema } from '@mastra/core/evals';
import { scoreTraces } from '@mastra/core/evals/scoreTraces';
import {
  tracesFilterSchema,
  tracesOrderBySchema,
  spanIdsSchema,
  listTracesResponseSchema,
  scoreTracesRequestSchema,
  scoreTracesResponseSchema,
  getTraceArgsSchema,
  getTraceResponseSchema,
  getTraceLightResponseSchema,
  getSpanArgsSchema,
  getSpanResponseSchema,
  dateRangeSchema,
  toTraceSpans,
  traceSpanSchema,
} from '@mastra/core/storage';
// `branches*`, `listBranches*`, and `getBranch*` schemas are new in
// @mastra/core@1.32.0; route them through a shim that tolerates older cores
// (see ./observability-storage-schemas.ts for full rationale).
import { z } from 'zod/v4';
import { HTTPException } from '../http-exception';
import type { ResponseType, ServerRoute } from '../server-adapter/routes';
import { createRoute, pickParams, wrapSchemaForQueryParams } from '../server-adapter/routes/route-builder';
import type { RouteConfig } from '../server-adapter/routes/route-builder';
import { handleError } from './error';
import { paginationArgsSchema } from './observability-list-query-schemas';
import { withObservabilityReader } from './observability-reader';
import type { ObservabilityReaderAccess } from './observability-reader';
import {
  assertObservabilityDeltaSupported,
  createObservabilityListQuerySchema,
  getObservabilityStore,
  getScoresStore,
  getStorage,
  OBSERVABILITY_LIST_ENDPOINTS,
} from './observability-shared';
import {
  branchesFilterSchema,
  branchesOrderBySchema,
  listBranchesResponseSchema,
  getBranchArgsSchema,
  getBranchResponseSchema,
  listTracesLightResponseSchema,
  batchDeleteTracesArgsSchema,
  batchDeleteTracesResponseSchema,
} from './observability-storage-schemas';

export * from './observability-new-endpoints';

// ============================================================================
// Legacy Parameter Support (backward compatibility with main branch API)
// ============================================================================

/**
 * Legacy query parameters from the old API (main branch).
 * These are accepted for backward compatibility and transformed to new format.
 */
const legacyQueryParamsSchema = z.object({
  // Old: dateRange was in pagination, now it's startedAt in filters
  dateRange: dateRangeSchema.optional(),
  // Old: name matched span names like "agent run: 'myAgent'"
  name: z.string().optional(),
  // entityType needs preprocessing to handle legacy 'workflow' value
  entityType: z.preprocess(val => (val === 'workflow' ? 'workflow_run' : val), z.string().optional()),
});

/**
 * Transforms legacy query parameters to the new format.
 * - dateRange -> startedAt (if startedAt not already set)
 * - name="agent run: 'x'" -> entityId='x', entityType='agent'
 * - name="workflow run: 'x'" -> entityId='x', entityType='workflow_run'
 * - entityType='workflow' -> entityType='workflow_run' (enum value fix)
 */
function transformLegacyParams(params: Record<string, unknown>): Record<string, unknown> {
  const result = { ...params };

  // Transform old entityType='workflow' -> 'workflow_run' to support direct handler usage in tests
  if (result.entityType === 'workflow') {
    result.entityType = 'workflow_run';
  }

  // Transform old dateRange -> new startedAt
  if (params.dateRange && !params.startedAt) {
    result.startedAt = params.dateRange;
    delete result.dateRange;
  }

  // Transform old name -> entityId + entityType
  // Old format: name matched span names like "agent run: 'myAgent'" or "workflow run: 'myWorkflow'"
  if (typeof params.name === 'string' && !params.entityId) {
    const agentMatch = params.name.match(/^agent run: '([^']+)'$/);
    const workflowMatch = params.name.match(/^workflow run: '([^']+)'$/);

    if (agentMatch) {
      result.entityId = agentMatch[1];
      result.entityType = 'agent';
    } else if (workflowMatch) {
      result.entityId = workflowMatch[1];
      result.entityType = 'workflow_run';
    }
    delete result.name;
  }

  return result;
}

// ============================================================================
// Route Definitions (new pattern - handlers defined inline with createRoute)
// ============================================================================

/** Filter shape shared by the full and lightweight trace list routes. */
const tracesListFilterSchema = tracesFilterSchema.extend({
  ...legacyQueryParamsSchema.shape, // Accept legacy params for backward compatibility
  entityType: z.preprocess(
    value => (value === 'workflow' ? 'workflow_run' : value),
    tracesFilterSchema.shape.entityType,
  ),
});

const listTracesQueryParamSchema = createObservabilityListQuerySchema(tracesListFilterSchema, tracesOrderBySchema);

/**
 * `createRoute`, plus `reader`: what an app with an observability reader (`new Observability({ reader })`)
 * does with the route. Without it, the reader is skipped and the route's own handler answers.
 */
function createObservabilityRoute<
  TPathSchema extends z.ZodTypeAny | undefined = undefined,
  TQuerySchema extends z.ZodTypeAny | undefined = undefined,
  TBodySchema extends z.ZodTypeAny | undefined = undefined,
  TResponseSchema extends z.ZodTypeAny | undefined = undefined,
  TResponseType extends ResponseType = 'json',
  TMethod extends string = string,
  TPath extends string = string,
>({
  reader,
  ...config
}: RouteConfig<TPathSchema, TQuerySchema, TBodySchema, TResponseSchema, TResponseType, TMethod, TPath> & {
  reader?: ObservabilityReaderAccess;
}) {
  const route = createRoute(config);
  return reader ? withObservabilityReader(route, reader) : route;
}

/** Route: GET /observability/traces - paginated trace listing with filtering and sorting. */
export const LIST_TRACES_ROUTE: ServerRoute = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces',
  mcp: {
    toolset: 'observability',
    name: 'list_traces',
    description:
      'List recent traces (agent runs, workflow runs, tool calls), newest first. Filter by entity, status, time range, or ids.',
    requires: capabilities => capabilities.observability !== null && !capabilities.observability.traceQuery,
  },
  responseType: 'json',
  queryParamSchema: listTracesQueryParamSchema,
  responseSchema: listTracesResponseSchema,
  summary: 'List traces',
  description:
    'Returns a paginated list of traces with optional filtering and sorting. In delta mode, returns only newly listed traces matching the filters.',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, mode, after, limit, ...params }) => {
    try {
      // Transform legacy params to new format before processing
      const transformedParams = transformLegacyParams(params);

      const filters = pickParams(tracesFilterSchema, transformedParams);
      const observabilityStore = await getObservabilityStore(mastra);
      if (mode === 'delta') {
        assertObservabilityDeltaSupported(observabilityStore, OBSERVABILITY_LIST_ENDPOINTS.traces);
        return await observabilityStore.listTraces({
          mode,
          filters,
          after: typeof after === 'string' ? after : undefined,
          limit,
        });
      }

      const pagination = pickParams(paginationArgsSchema, transformedParams);
      const orderBy = pickParams(tracesOrderBySchema, transformedParams);
      return await observabilityStore.listTraces({ filters, pagination, orderBy });
    } catch (error) {
      return handleError(error, 'Error listing traces');
    }
  },
});

/** Route: GET /observability/traces/light - paginated lightweight trace listing with filtering and sorting. */
export const LIST_TRACES_LIGHT_ROUTE = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/light',
  responseType: 'json',
  queryParamSchema: listTracesQueryParamSchema,
  responseSchema: listTracesLightResponseSchema,
  summary: 'List lightweight traces',
  description:
    'Returns a paginated list of lightweight traces with optional filtering and sorting. In delta mode, returns only newly listed traces matching the filters.',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, mode, after, limit, ...params }) => {
    try {
      const transformedParams = transformLegacyParams(params);

      const filters = pickParams(tracesFilterSchema, transformedParams);
      const observabilityStore = await getObservabilityStore(mastra);

      // Every current store answers `listTracesLight` — stores without a dedicated
      // implementation inherit the base class's projection fallback. This guard is
      // only for an older `@mastra/core` whose base class predates the method, where
      // calling it would throw `TypeError: ... is not a function`; there we fall back
      // to `listTraces` so consumers still get a response.
      const store = observabilityStore as { listTracesLight?: unknown };
      const supportsLight = typeof store.listTracesLight === 'function';

      if (mode === 'delta') {
        assertObservabilityDeltaSupported(observabilityStore, OBSERVABILITY_LIST_ENDPOINTS.traces);
        const deltaArgs = {
          mode,
          filters,
          after: typeof after === 'string' ? after : undefined,
          limit,
        } as const;
        return supportsLight
          ? await observabilityStore.listTracesLight(deltaArgs)
          : await observabilityStore.listTraces(deltaArgs);
      }

      const pagination = pickParams(paginationArgsSchema, transformedParams);
      const orderBy = pickParams(tracesOrderBySchema, transformedParams);

      if (!supportsLight) {
        return await observabilityStore.listTraces({ filters, pagination, orderBy });
      }
      return await observabilityStore.listTracesLight({ filters, pagination, orderBy });
    } catch (error) {
      return handleError(error, 'Error listing lightweight traces');
    }
  },
});

/** Route: GET /observability/branches - paginated branch-anchor span listing across all traces. */
export const LIST_BRANCHES_ROUTE = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/branches',
  responseType: 'json',
  queryParamSchema: createObservabilityListQuerySchema(branchesFilterSchema, branchesOrderBySchema),
  responseSchema: listBranchesResponseSchema,
  summary: 'List trace branches',
  description:
    'Returns a paginated list of branch-anchor spans (e.g., AGENT_RUN, WORKFLOW_RUN, TOOL_CALL) across all traces. Unlike listTraces (one row per root-rooted trace), each row here is a single anchor span -- including ones nested under a different root entity. In delta mode, returns only newly listed branch rows matching the filters.',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, mode, after, limit, ...params }) => {
    try {
      const filters = pickParams(branchesFilterSchema, params);
      const observabilityStore = await getObservabilityStore(mastra);
      if (mode === 'delta') {
        assertObservabilityDeltaSupported(observabilityStore, OBSERVABILITY_LIST_ENDPOINTS.branches);
        return await observabilityStore.listBranches({
          mode,
          filters,
          after: typeof after === 'string' ? after : undefined,
          limit,
        });
      }

      const pagination = pickParams(paginationArgsSchema, params);
      const orderBy = pickParams(branchesOrderBySchema, params);
      return await observabilityStore.listBranches({ filters, pagination, orderBy });
    } catch (error) {
      return handleError(error, 'Error listing branches');
    }
  },
});

/** Route: GET /observability/traces/:traceId/branches/:spanId - retrieve the subtree rooted at a span. */
export const GET_BRANCH_ROUTE = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId/branches/:spanId',
  responseType: 'json',
  pathParamSchema: getBranchArgsSchema.pick({ traceId: true, spanId: true }),
  queryParamSchema: wrapSchemaForQueryParams(getBranchArgsSchema.pick({ depth: true })),
  responseSchema: getBranchResponseSchema,
  summary: 'Get trace branch by span ID',
  description:
    'Returns the subtree of spans rooted at the given span. The optional `depth` query param bounds descendant levels below the anchor (0 = anchor only; omitted = full subtree).',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, traceId, spanId, depth }) => {
    try {
      const observabilityStore = await getObservabilityStore(mastra);
      const branch = await observabilityStore.getBranch({ traceId, spanId, depth });

      if (!branch) {
        throw new HTTPException(404, { message: `Branch not found for span '${spanId}' in trace '${traceId}'` });
      }

      return branch;
    } catch (error) {
      return handleError(error, 'Error getting branch');
    }
  },
});
/** Route: GET /observability/traces/:traceId - retrieve a single trace with all spans. */
export const GET_TRACE_ROUTE: ServerRoute = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId',
  responseType: 'json',
  pathParamSchema: getTraceArgsSchema,
  responseSchema: getTraceResponseSchema.extend({ spans: z.array(traceSpanSchema) }),
  summary: 'Get AI trace by ID',
  description: 'Returns a complete AI trace with all spans by trace ID',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, traceId }) => {
    try {
      const observabilityStore = await getObservabilityStore(mastra);
      const trace = await observabilityStore.getTrace({ traceId });

      if (!trace) {
        throw new HTTPException(404, { message: `Trace with ID '${traceId}' not found` });
      }

      // Stored SpanRecords carry no status field; derive it from error/endedAt so
      // trace-detail spans match the status shown in trace list rows.
      return { ...trace, spans: toTraceSpans(trace.spans) };
    } catch (error) {
      return handleError(error, 'Error getting trace');
    }
  },
});

/** Route: GET /observability/traces/:traceId/light - lightweight trace for timeline rendering. */
export const GET_TRACE_LIGHT_ROUTE: ServerRoute = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId/light',
  mcp: {
    toolset: 'observability',
    name: 'get_trace',
    description:
      'Get a trace as light span records (ids, parent, name, type, timing, status, entity). Call get_span for a span’s input, output and attributes.',
    requires: capabilities => capabilities.observability !== null,
  },
  responseType: 'json',
  pathParamSchema: getTraceArgsSchema,
  responseSchema: getTraceLightResponseSchema,
  summary: 'Get lightweight AI trace by ID',
  description:
    'Returns a trace with lightweight span data (timeline fields only, excludes input/output/attributes/metadata/tags/links)',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, traceId }) => {
    try {
      const observabilityStore = await getObservabilityStore(mastra);
      const trace = await observabilityStore.getTraceLight({ traceId });

      if (!trace) {
        throw new HTTPException(404, { message: `Trace with ID '${traceId}' not found` });
      }

      return trace;
    } catch (error) {
      return handleError(error, 'Error getting lightweight trace');
    }
  },
});

/** Route: GET /observability/traces/:traceId/spans/:spanId - get a single span with full details. */
export const GET_SPAN_ROUTE: ServerRoute = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId/spans/:spanId',
  mcp: {
    toolset: 'observability',
    name: 'get_span',
    description: 'Get one span of a trace.',
    requires: capabilities => capabilities.observability !== null,
  },
  responseType: 'json',
  pathParamSchema: getSpanArgsSchema,
  responseSchema: getSpanResponseSchema,
  summary: 'Get a single span by ID',
  description: 'Returns a complete span record with all details by trace ID and span ID',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, traceId, spanId }) => {
    try {
      const observabilityStore = await getObservabilityStore(mastra);
      const span = await observabilityStore.getSpan({ traceId, spanId });

      if (!span) {
        throw new HTTPException(404, { message: `Span not found` });
      }

      return span;
    } catch (error) {
      return handleError(error, 'Error getting span');
    }
  },
});

/** Route: GET /observability/traces/:traceId/trajectory - extract trajectory from a trace. */
export const GET_TRACE_TRAJECTORY_ROUTE = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId/trajectory',
  mcp: {
    toolset: 'observability',
    name: 'get_trace_trajectory',
    description: 'Get the ordered steps of a trace (model calls, tool calls, workflow steps) as a trajectory.',
    requires: capabilities => capabilities.observability !== null,
  },
  responseType: 'json',
  pathParamSchema: getTraceArgsSchema,
  responseSchema: z.object({
    steps: z.array(z.unknown()),
    totalDurationMs: z.number().optional(),
    rawOutput: z.unknown().optional(),
    rawWorkflowResult: z.unknown().optional(),
  }),
  summary: 'Extract trajectory from trace',
  description: 'Extracts a structured trajectory (ordered steps) from a trace by analyzing its spans',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, traceId }) => {
    try {
      const observabilityStore = await getObservabilityStore(mastra);
      const trace = await observabilityStore.getTrace({ traceId });

      if (!trace) {
        throw new HTTPException(404, { message: `Trace with ID '${traceId}' not found` });
      }

      const trajectory = extractTrajectoryFromTrace(trace.spans);
      return trajectory;
    } catch (error) {
      return handleError(error, 'Error extracting trajectory from trace');
    }
  },
});

/** Route: POST /observability/traces/delete - batch delete traces with cross-signal cascade. */
export const DELETE_TRACES_ROUTE: ServerRoute = createObservabilityRoute({
  reader: { mode: 'unsupported' },
  method: 'POST',
  path: '/observability/traces/delete',
  responseType: 'json',
  bodySchema: batchDeleteTracesArgsSchema.pick({ traceIds: true }),
  responseSchema: batchDeleteTracesResponseSchema,
  maxBodySize: 256 * 1024,
  summary: 'Delete traces',
  description:
    'Deletes traces by ID, cascading to all associated data: spans, trace roots/branches, and signal events (scores, feedback, metrics, logs) that reference the deleted traces. Signals without a trace ID are untouched. Experiment traces are deleted like any other trace. On ClickHouse-backed stores, deletes are lightweight and reads may briefly return deleted rows until the delete is fully applied.',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, traceIds }) => {
    try {
      const observabilityStore = await getObservabilityStore(mastra);
      await observabilityStore.batchDeleteTraces({ traceIds });
      return { success: true as const };
    } catch (error) {
      return handleError(error, 'Error deleting traces');
    }
  },
});

/** Route: POST /observability/traces/score - score traces using a specified scorer (fire-and-forget). */
export const SCORE_TRACES_ROUTE = createObservabilityRoute({
  reader: { mode: 'unsupported' },
  method: 'POST',
  path: '/observability/traces/score',
  responseType: 'json',
  bodySchema: scoreTracesRequestSchema,
  responseSchema: scoreTracesResponseSchema,
  summary: 'Score traces',
  description: 'Scores one or more traces using a specified scorer (fire-and-forget)',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, ...params }) => {
    try {
      // Validate storage exists before starting background task
      getStorage(mastra);

      const { scorerName, targets } = params;

      const scorer = mastra.getScorerById(scorerName);
      if (!scorer) {
        throw new HTTPException(404, { message: `Scorer '${scorerName}' not found` });
      }

      scoreTraces({
        scorerId: scorer.config.id || scorer.config.name,
        targets,
        mastra,
      }).catch(error => {
        const logger = mastra.getLogger();
        logger?.error(`Background trace scoring failed: ${error.message}`, error);
      });

      return {
        status: 'success',
        message: `Scoring started for ${targets.length} ${targets.length === 1 ? 'trace' : 'traces'}`,
        traceCount: targets.length,
      };
    } catch (error) {
      return handleError(error, 'Error processing trace scoring');
    }
  },
});

export const LIST_SCORES_BY_SPAN_ROUTE = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId/:spanId/scores',
  responseType: 'json',
  pathParamSchema: spanIdsSchema,
  // List endpoints accept optional query params; use partial() to allow empty queries.
  queryParamSchema: wrapSchemaForQueryParams(paginationArgsSchema.partial()),
  responseSchema: listScoresResponseSchema,
  summary: 'List scores by span',
  description: 'Returns all scores for a specific span within a trace',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, ...params }) => {
    try {
      const pagination = pickParams(paginationArgsSchema, params);
      const spanIds = pickParams(spanIdsSchema, params);

      const scoresStore = await getScoresStore(mastra);

      return await scoresStore.listScoresBySpan({
        ...spanIds,
        pagination,
      });
    } catch (error) {
      return handleError(error, 'Error getting scores by span');
    }
  },
});

export const LIST_SCORES_BY_TRACE_ROUTE = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId/scores',
  responseType: 'json',
  pathParamSchema: getTraceArgsSchema,
  // List endpoints accept optional query params; use partial() to allow empty queries.
  queryParamSchema: wrapSchemaForQueryParams(paginationArgsSchema.partial()),
  responseSchema: listScoresResponseSchema,
  summary: 'List scores by trace',
  description: 'Returns all scores for a trace, whichever of its spans they were saved on',
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, ...params }) => {
    try {
      const pagination = pickParams(paginationArgsSchema, params);
      const { traceId } = pickParams(getTraceArgsSchema, params);

      const scoresStore = await getScoresStore(mastra);

      // A store or core older than `listScoresByTrace` lists the root span's scores, as Studio did before.
      const store = scoresStore as { listScoresByTrace?: unknown };
      if (typeof store.listScoresByTrace === 'function') {
        try {
          return await scoresStore.listScoresByTrace({ traceId, pagination });
        } catch (error) {
          if (!(error instanceof MastraError && error.id === 'SCORES_STORAGE_LIST_SCORES_BY_TRACE_NOT_IMPLEMENTED')) {
            throw error;
          }
        }
      }
      const observabilityStore = await getObservabilityStore(mastra);
      const root = await observabilityStore.getRootSpan({ traceId });
      if (!root) {
        throw new HTTPException(404, { message: `Trace with ID '${traceId}' not found` });
      }
      return await scoresStore.listScoresBySpan({ traceId, spanId: root.span.spanId, pagination });
    } catch (error) {
      return handleError(error, 'Error getting scores by trace');
    }
  },
});

const getTraceScoreArgsSchema = z.object({ traceId: z.string().min(1), scoreId: z.string().min(1) });

export const GET_TRACE_SCORE_ROUTE = createObservabilityRoute({
  reader: { mode: 'read' },
  method: 'GET',
  path: '/observability/traces/:traceId/scores/:scoreId',
  responseType: 'json',
  pathParamSchema: getTraceScoreArgsSchema,
  responseSchema: z.object({ score: scoreRowDataSchema.nullable() }),
  summary: 'Get a trace score',
  description: "Returns one of a trace's scores by ID, whichever of its spans it was saved on",
  tags: ['Observability'],
  requiresAuth: true,
  handler: async ({ mastra, ...params }) => {
    try {
      const { traceId, scoreId } = pickParams(getTraceScoreArgsSchema, params);
      const scoresStore = await getScoresStore(mastra);
      const score = await scoresStore.getScoreById({ id: scoreId });
      return { score: score?.traceId === traceId ? score : null };
    } catch (error) {
      return handleError(error, 'Error getting trace score');
    }
  },
});
