import {
  // Metrics list
  metricsFilterSchema,
  metricsOrderBySchema,
  listMetricsResponseSchema,
  // Logs
  logsFilterSchema,
  logsOrderBySchema,
  listLogsResponseSchema,
  // Scores (observability)
  scoresFilterSchema,
  scoresOrderBySchema,
  listScoresResponseSchema as obsListScoresResponseSchema,
  createScoreBodySchema,
  createScoreResponseSchema,
  deleteScoresArgsSchema,
  deleteScoresResponseSchema,
  scoreRecordSchema,
  getScoreAggregateArgsSchema,
  getScoreAggregateResponseSchema,
  getScoreBreakdownArgsSchema,
  getScoreBreakdownResponseSchema,
  getScoreTimeSeriesArgsSchema,
  getScoreTimeSeriesResponseSchema,
  getScorePercentilesArgsSchema,
  getScorePercentilesResponseSchema,
  // Feedback
  feedbackFilterSchema,
  feedbackOrderBySchema,
  feedbackRecordSchema,
  feedbackReviewStatusSchema,
  createFeedbackBodySchema,
  replaceFeedbackBodySchema,
  createFeedbackResponseSchema,
  deleteFeedbackArgsSchema,
  deleteFeedbackResponseSchema,
  getFeedbackAggregateArgsSchema,
  getFeedbackAggregateResponseSchema,
  getFeedbackBreakdownArgsSchema,
  getFeedbackBreakdownResponseSchema,
  getFeedbackTimeSeriesArgsSchema,
  getFeedbackTimeSeriesResponseSchema,
  getFeedbackPercentilesArgsSchema,
  getFeedbackPercentilesResponseSchema,
  // Metrics OLAP
  getMetricAggregateArgsSchema,
  getMetricAggregateResponseSchema,
  getMetricBreakdownArgsSchema,
  getMetricBreakdownResponseSchema,
  getMetricTimeSeriesArgsSchema,
  getMetricTimeSeriesResponseSchema,
  getMetricPercentilesArgsSchema,
  getMetricPercentilesResponseSchema,
  // Discovery
  getMetricNamesArgsSchema,
  getMetricNamesResponseSchema,
  getMetricLabelKeysArgsSchema,
  getMetricLabelKeysResponseSchema,
  getMetricLabelValuesArgsSchema,
  getMetricLabelValuesResponseSchema,
  getEntityTypesResponseSchema,
  getEntityNamesArgsSchema,
  getEntityNamesResponseSchema,
  getServiceNamesResponseSchema,
  getEnvironmentsResponseSchema,
  getTagsArgsSchema,
  getTagsResponseSchema,
} from '@internal/core/storage';
import { coreFeatures } from '@mastra/core/features';
import { generateSignalId } from '@mastra/core/observability';
import type { ValidationErrorHook } from '@mastra/core/server';
import * as coreStorage from '@mastra/core/storage';
import { z } from 'zod/v4';
import {
  MASTRA_AUTH_MODE_KEY,
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_USER_ROLES_KEY,
  MASTRA_USER_KEY,
  MASTRA_CLIENT_TYPE_HEADER,
  isStudioClientTypeHeader,
} from '../constants';
import { HTTPException } from '../http-exception';
import { feedbackResponseSchema, listFeedbackResponseSchema } from '../schemas/feedback';
import { observabilityStorageCapabilitiesSchema } from '../schemas/system';
import type { InferParams, RouteMCPConfig, ServerContext, ServerRouteHandler } from '../server-adapter/routes';
import { createRoute, pickParams, wrapSchemaForQueryParams } from '../server-adapter/routes/route-builder';
import { prepareAuthorEnrichment } from './author-enrichment';
import { getCallerPermissions } from './authorship';
import { handleError } from './error';
import { exportPersistedEvent, persistedFeedbackEvent, persistedScoreEvent } from './observability-export';
import { paginationArgsSchema } from './observability-list-query-schemas';
import { refuseWithObservabilityReader, withObservabilityReader } from './observability-reader';
import {
  isTraceQueryUnsupportedError,
  assertObservabilityDeltaSupported,
  assertObservabilitySpanQuerySupported,
  assertObservabilitySpanDurationSortSupported,
  assertObservabilitySpanModelProviderSortSupported,
  assertObservabilitySpanQueryFieldsSupported,
  assertObservabilitySpanAggregateModelDimensionsSupported,
  assertObservabilityAggregateTimeToFirstMeasuresSupported,
  filterObservabilityAggregateMeasureDescriptors,
  assertObservabilitySpanQueryModelFieldsSupported,
  assertObservabilitySpanQueryOutcomeFieldsSupported,
  assertObservabilityTraceQueryOutcomeFieldsSupported,
  assertObservabilityThreadQuerySupported,
  assertObservabilityTraceAggregateSupported,
  assertObservabilitySpanAggregateSupported,
  assertObservabilityTraceQueryTenantScopeSupported,
  OBSERVABILITY_TRACE_QUERY_TENANT_SCOPE_CORE_FEATURE,
  OBSERVABILITY_TRACE_QUERY_TENANT_SCOPE_UPGRADE_MESSAGE,
  assertObservabilityTraceQueryDiscoverySupported,
  assertObservabilityTraceQueryContextFieldsSupported,
  assertObservabilityTraceQueryRootDurationSupported,
  assertObservabilityTraceQueryTimeToFirstChunkSupported,
  assertObservabilityTraceQueryTimeToFirstChunkSortSupported,
  assertObservabilityTraceQueryTimeToFirstTokenSupported,
  assertObservabilityTraceQueryTimeToFirstTokenSortSupported,
  assertObservabilityTraceQueryRootSpanFieldsSupported,
  assertObservabilityTraceQueryRootSpanValuesSupported,
  supportsObservabilityTraceQueryRootSpanField,
  isObservabilityOutcomeField,
  supportsObservabilityTraceQueryOutcomeFields,
  assertObservabilityTraceQuerySupported,
  createObservabilityListQuerySchema,
  getObservabilityStorageCapabilities,
  getObservabilityStore,
  NEW_ROUTE_DEFS,
  NO_OBSERVABILITY_STORAGE_CAPABILITIES,
  OBSERVABILITY_LIST_ENDPOINTS,
  supportsObservabilityTraceQueryContextField,
  supportsObservabilityTraceQueryRootDuration,
  supportsObservabilityTraceQueryTimeToFirstChunk,
  supportsObservabilityTraceQueryTimeToFirstToken,
  supportsObservabilityTraceAggregate,
  supportsSpanQueryCore,
  supportsTraceAggregateCore,
  supportsSpanAggregateCore,
  supportsTraceQueryDiscoveryCore,
  withDiscoveryFallback,
} from './observability-shared';
import type { RouteDetails } from './observability-shared';
import { resolveSignalContext } from './observability-signal-context';

// For the POST routes that take their input in the body. Without a query schema, the caller's raw query
// would reach the handler next to the body fields, unvalidated.
const noQueryParams = z.object({});

function createNewRoute<
  TPathSchema extends z.ZodTypeAny | undefined = undefined,
  TQuerySchema extends z.ZodTypeAny | undefined = undefined,
  TBodySchema extends z.ZodTypeAny | undefined = undefined,
  TResponseSchema extends z.ZodTypeAny | undefined = undefined,
>(
  def: RouteDetails,
  config: {
    pathParamSchema?: TPathSchema;
    queryParamSchema?: TQuerySchema;
    bodySchema?: TBodySchema;
    responseSchema?: TResponseSchema;
    onValidationError?: ValidationErrorHook;
    maxBodySize?: number;
    mcp?: RouteMCPConfig;
    preserveHttpExceptions?: boolean;
    isCoreSupported?: () => boolean;
    onUnsupportedCore?: () => never;
    /** The app's observability reader answers this route. Without it, the route's own handler answers. */
    reader?: boolean;
    handler: ServerRouteHandler<InferParams<TPathSchema, TQuerySchema, TBodySchema>>;
  },
) {
  const { handler, preserveHttpExceptions, isCoreSupported, onUnsupportedCore, reader, ...schemas } = config;
  const route = createRoute({
    ...def,
    ...schemas,
    responseType: 'json' as const,
    tags: ['Observability'],
    requiresAuth: true,
    handler: (async (params: InferParams<TPathSchema, TQuerySchema, TBodySchema> & ServerContext) => {
      try {
        if (!coreFeatures.has('observability:v1.13.2') || (isCoreSupported && !isCoreSupported())) {
          if (onUnsupportedCore) onUnsupportedCore();
          throw new HTTPException(501, {
            message: 'New observability endpoints require @mastra/core >= 1.13.2, please upgrade.',
          });
        }

        return await handler(params);
      } catch (error) {
        if (preserveHttpExceptions && error instanceof HTTPException) throw error;
        return handleError(error, `Error calling: '${def.summary.toLocaleLowerCase()}'`);
      }
    }) as ServerRouteHandler<
      InferParams<TPathSchema, TQuerySchema, TBodySchema>,
      TResponseSchema extends z.ZodTypeAny ? z.infer<TResponseSchema> : unknown,
      'json'
    >,
  });
  return reader ? withObservabilityReader(route) : route;
}

// ============================================================================
// Trace query route
// ============================================================================

const traceQueryMalformedBodyErrorSchema = z
  .object({
    error: z.literal('Invalid request body'),
    issues: z.array(z.object({ field: z.literal('body'), message: z.string() }).strict()),
  })
  .strict();

const traceQueryBodyTooLargeErrorSchema = z
  .object({
    error: z.literal('Request body too large'),
  })
  .strict();

const traceQueryMalformedCursorErrorSchema = z
  .object({
    code: z.literal('TRACE_QUERY_CURSOR_MALFORMED'),
    message: z.string(),
  })
  .strict();

const traceQueryCursorConflictErrorSchema = z
  .object({
    code: z.literal('TRACE_QUERY_CURSOR_CONFLICT'),
    message: z.string(),
  })
  .strict();

const traceQueryValidationIssueSchema = z
  .object({
    code: z.string(),
    path: z.array(z.union([z.string(), z.number()])),
    message: z.string(),
  })
  .strict();

const traceQueryValidationResponseSchema = z
  .object({
    code: z.literal('TRACE_QUERY_INVALID'),
    message: z.string(),
    issues: z.array(traceQueryValidationIssueSchema),
  })
  .strict();

const traceQueryUnsupportedErrorSchema = z
  .object({
    code: z.literal('TRACE_QUERY_UNSUPPORTED'),
    message: z.string(),
  })
  .strict();

const traceQueryTimeoutErrorSchema = z
  .object({
    code: z.literal('TRACE_QUERY_EXECUTION_TIMEOUT'),
    message: z.string(),
  })
  .strict();

const traceQueryResourceLimitErrorSchema = z
  .object({
    code: z.literal('TRACE_QUERY_RESOURCE_LIMIT'),
    message: z.string(),
  })
  .strict();

const traceQueryDiscoveryUnsupportedErrorSchema = z
  .object({
    code: z.literal('TRACE_QUERY_DISCOVERY_UNSUPPORTED'),
    message: z.string(),
  })
  .strict();

/** What a query route answers when an observability reader can't apply the request's tenant scope. */
const observabilityReaderUnsupportedErrorSchema = z
  .object({
    code: z.literal('OBSERVABILITY_READER_UNSUPPORTED'),
    message: z.string(),
  })
  .strict();

const traceQueryValidationError: ValidationErrorHook = error => ({
  status: 422,
  body: {
    code: 'TRACE_QUERY_INVALID',
    message: 'The trace query is invalid',
    issues: error.issues.map(issue => ({
      code: 'invalid_request',
      path: issue.path.map(part => (typeof part === 'symbol' ? String(part) : part)),
      message: issue.message,
    })),
  },
});

function throwTraceQueryError(status: 400 | 409 | 413 | 422 | 501 | 503 | 504, body: Record<string, unknown>): never {
  const message = typeof body.message === 'string' ? body.message : 'Trace query failed';
  throw new HTTPException(status, {
    message,
    res: new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  });
}

const throwTraceQueryDiscoveryCoreUnsupported = () =>
  throwTraceQueryError(501, {
    code: 'TRACE_QUERY_DISCOVERY_UNSUPPORTED',
    message: 'Trace query discovery requires a newer @mastra/core. Please upgrade.',
  });

/**
 * Trusted tenant scope for trace queries. `organizationId` is a reserved request-context
 * key that only server-side auth may establish (see `isReservedRequestContextKey`), so a
 * caller can't widen it through the request body. Absent key means self-hosted: no scope.
 */
function resolveTraceQueryScope(
  requestContext: { get(key: string): unknown },
  unsupportedCode:
    | 'TRACE_QUERY_UNSUPPORTED'
    | 'TRACE_QUERY_DISCOVERY_UNSUPPORTED'
    | 'TRACE_AGGREGATE_UNSUPPORTED'
    | 'SPAN_QUERY_UNSUPPORTED'
    | 'SPAN_AGGREGATE_UNSUPPORTED' = 'TRACE_QUERY_UNSUPPORTED',
): coreStorage.TraceQueryTenantScope | undefined {
  const organizationId = requestContext.get('organizationId');
  if (typeof organizationId !== 'string' || organizationId.length === 0) return undefined;
  // An older @mastra/core ignores the scope option; a scoped request must not run unscoped.
  // Each route reports its own declared 501 code so the body matches its OpenAPI schema.
  if (!coreFeatures.has(OBSERVABILITY_TRACE_QUERY_TENANT_SCOPE_CORE_FEATURE)) {
    throwTraceQueryError(501, {
      code: unsupportedCode,
      message: OBSERVABILITY_TRACE_QUERY_TENANT_SCOPE_UPGRADE_MESSAGE,
    });
  }
  return { organizationId };
}

export const QUERY_TRACES = createNewRoute(NEW_ROUTE_DEFS.QUERY_TRACES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability',
    name: 'query_traces',
    description:
      'Search traces with a structured query (filters on root span fields, entity, status, duration, time range). Call get_trace_query_fields for the fields you can filter on.',
    requires: capabilities => capabilities.observability?.traceQuery === true,
  },
  bodySchema: coreStorage.traceQueryRequestSchema,
  responseSchema: coreStorage.traceQueryResponseSchema,
  onValidationError: traceQueryValidationError,
  maxBodySize: 256 * 1024,
  preserveHttpExceptions: true,
  handler: async ({
    mastra,
    requestContext,
    timeRange,
    where,
    rootSource,
    group,
    orderBy,
    page,
    pagination,
    mode,
    after,
    limit,
    ...legacy
  }) => {
    if ('textSearch' in legacy && legacy.textSearch !== undefined) {
      throwTraceQueryError(501, {
        code: 'TRACE_QUERY_UNSUPPORTED',
        message: 'The experimental textSearch field is no longer supported',
      });
    }
    if (rootSource === 'aggregated') {
      throwTraceQueryError(501, {
        code: 'TRACE_QUERY_UNSUPPORTED',
        message: 'Aggregated trace roots are not supported by this server',
      });
    }
    let plan;
    try {
      const user = requestContext.get(MASTRA_USER_KEY);
      const userId = user && typeof user === 'object' && 'id' in user ? user.id : undefined;
      const roles = requestContext.get(MASTRA_USER_ROLES_KEY);
      const authorizationBinding =
        mode === 'delta' || pagination !== undefined
          ? JSON.stringify({
              userId: typeof userId === 'string' || typeof userId === 'number' ? userId : null,
              resourceId: requestContext.get(MASTRA_RESOURCE_ID_KEY) ?? null,
              organizationId: requestContext.get('organizationId') ?? null,
              authMode: requestContext.get(MASTRA_AUTH_MODE_KEY) ?? null,
              permissions: [...new Set(getCallerPermissions(requestContext))].sort(),
              roles: Array.isArray(roles)
                ? [...new Set(roles.filter((role): role is string => typeof role === 'string'))].sort()
                : [],
            })
          : undefined;
      plan = coreStorage.planTraceQuery(
        {
          timeRange,
          where,
          ...(rootSource === undefined || rootSource === 'legacy' ? {} : { rootSource }),
          group,
          orderBy,
          page,
          pagination,
          mode,
          after,
          limit,
        },
        { authorizationBinding, scope: resolveTraceQueryScope(requestContext) },
      );
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      if (error instanceof coreStorage.TraceQueryCursorError) {
        throwTraceQueryError(error.code === 'TRACE_QUERY_CURSOR_CONFLICT' ? 409 : 400, {
          code: error.code,
          message: error.message,
        });
      }
      throw error;
    }

    let observabilityStore: Awaited<ReturnType<typeof getObservabilityStore>>;
    try {
      observabilityStore = await getObservabilityStore(mastra);
      assertObservabilityTraceQuerySupported(observabilityStore);
      assertObservabilityTraceQueryRootDurationSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryContextFieldsSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryTimeToFirstChunkSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryTimeToFirstTokenSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryRootSpanFieldsSupported(observabilityStore, plan);
      assertObservabilityTraceQueryOutcomeFieldsSupported(observabilityStore, plan);
      assertObservabilityTraceQueryTimeToFirstChunkSortSupported(observabilityStore, plan.orderBy);
      assertObservabilityTraceQueryTimeToFirstTokenSortSupported(observabilityStore, plan.orderBy);
      assertObservabilityTraceQueryTenantScopeSupported(observabilityStore, plan.scope);
      if (plan.paginationMode === 'delta' && !observabilityStore.getFeatures()?.includes('delta-polling')) {
        throw new HTTPException(501, { message: 'This storage provider does not support observability delta polling' });
      }
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      if (error instanceof HTTPException && error.status === 501) {
        throwTraceQueryError(501, { code: 'TRACE_QUERY_UNSUPPORTED', message: error.message });
      }
      throw error;
    }

    try {
      return await observabilityStore.queryTraces(plan);
    } catch (error) {
      if (isTraceQueryUnsupportedError(error)) {
        throwTraceQueryError(501, { code: 'TRACE_QUERY_UNSUPPORTED', message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryCursorError) {
        throwTraceQueryError(error.code === 'TRACE_QUERY_CURSOR_CONFLICT' ? 409 : 400, {
          code: error.code,
          message: error.message,
        });
      }
      if (error instanceof coreStorage.TraceQueryExecutionError) {
        throwTraceQueryError(504, { code: error.code, message: error.message });
      }
      throw error;
    }
  },
});

if (QUERY_TRACES.openapi) {
  QUERY_TRACES.openapi.responses[400] = {
    description: 'Malformed JSON or malformed cursor',
    content: {
      'application/json': {
        schema: z.union([traceQueryMalformedBodyErrorSchema, traceQueryMalformedCursorErrorSchema]),
      },
    },
  };
  QUERY_TRACES.openapi.responses[409] = {
    description: 'Cursor does not match the normalized query',
    content: { 'application/json': { schema: traceQueryCursorConflictErrorSchema } },
  };
  QUERY_TRACES.openapi.responses[413] = {
    description: 'Request body exceeds 256 KiB',
    content: { 'application/json': { schema: traceQueryBodyTooLargeErrorSchema } },
  };
  QUERY_TRACES.openapi.responses[422] = {
    description: 'Structurally or semantically invalid trace query',
    content: { 'application/json': { schema: traceQueryValidationResponseSchema } },
  };
  QUERY_TRACES.openapi.responses[501] = {
    description:
      "The configured observability store does not support trace queries, or an observability reader can't apply the request's tenant scope",
    content: {
      'application/json': {
        schema: z.union([traceQueryUnsupportedErrorSchema, observabilityReaderUnsupportedErrorSchema]),
      },
    },
  };
  QUERY_TRACES.openapi.responses[504] = {
    description: 'Trace query exceeded the configured database execution timeout',
    content: { 'application/json': { schema: traceQueryTimeoutErrorSchema } },
  };
}

// ============================================================================
// Trace aggregate route
// ============================================================================

const traceAggregateUnsupportedErrorSchema = z
  .object({
    code: z.literal('TRACE_AGGREGATE_UNSUPPORTED'),
    message: z.string(),
  })
  .strict();

/** Never echoes caller input: only the predicate-complexity issue keeps its own fixed message. */
const traceAggregateValidationError: ValidationErrorHook = error => ({
  status: 422,
  body: {
    code: 'TRACE_QUERY_INVALID',
    message: 'The trace aggregate query is invalid',
    issues: error.issues.map(issue => {
      const predicateTooComplex =
        issue.code === 'custom' && issue.message === coreStorage.TRACE_QUERY_PREDICATE_COMPLEXITY_MESSAGE;
      return {
        code: predicateTooComplex ? 'predicate_too_complex' : 'invalid_request',
        path: issue.path.map(part => (typeof part === 'symbol' ? String(part) : part)),
        message: predicateTooComplex
          ? coreStorage.TRACE_QUERY_PREDICATE_COMPLEXITY_MESSAGE
          : 'The value does not match the trace-aggregate request contract',
      };
    }),
  },
});

export const AGGREGATE_TRACES = createNewRoute(NEW_ROUTE_DEFS.AGGREGATE_TRACES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability',
    name: 'aggregate_traces',
    description: 'Aggregate traces (counts, durations, error rates), optionally grouped and bucketed over time.',
    requires: capabilities => capabilities.observability?.traceAggregate === true,
  },
  bodySchema: coreStorage.traceAggregateRequestSchema,
  responseSchema: coreStorage.traceAggregateResponseSchema,
  onValidationError: traceAggregateValidationError,
  maxBodySize: 256 * 1024,
  preserveHttpExceptions: true,
  isCoreSupported: supportsTraceAggregateCore,
  onUnsupportedCore: () =>
    throwTraceQueryError(501, {
      code: 'TRACE_AGGREGATE_UNSUPPORTED',
      message: 'Trace aggregation requires a newer @mastra/core. Please upgrade.',
    }),
  handler: async ({
    mastra,
    requestContext,
    timeRange,
    where,
    groupBy,
    interval,
    measures,
    having,
    orderBy,
    limit,
  }) => {
    let plan;
    try {
      plan = coreStorage.planTraceAggregate(
        {
          timeRange,
          where,
          groupBy,
          interval,
          measures,
          having,
          orderBy,
          limit,
        },
        { scope: resolveTraceQueryScope(requestContext, 'TRACE_AGGREGATE_UNSUPPORTED') },
      );
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      throw error;
    }

    let observabilityStore: Awaited<ReturnType<typeof getObservabilityStore>>;
    try {
      observabilityStore = await getObservabilityStore(mastra);
      assertObservabilityTraceAggregateSupported(observabilityStore);
      assertObservabilityTraceQueryRootDurationSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryContextFieldsSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryTimeToFirstChunkSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryTimeToFirstTokenSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryRootSpanFieldsSupported(observabilityStore, plan);
      assertObservabilityTraceQueryOutcomeFieldsSupported(observabilityStore, plan);
      assertObservabilityAggregateTimeToFirstMeasuresSupported(observabilityStore, plan);
      assertObservabilityTraceQueryTenantScopeSupported(observabilityStore, plan.scope);
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      if (error instanceof HTTPException && error.status === 501) {
        throwTraceQueryError(501, { code: 'TRACE_AGGREGATE_UNSUPPORTED', message: error.message });
      }
      throw error;
    }

    try {
      return await observabilityStore.aggregateTraces(plan);
    } catch (error) {
      if (isTraceQueryUnsupportedError(error)) {
        throwTraceQueryError(501, { code: 'TRACE_AGGREGATE_UNSUPPORTED', message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryResourceLimitError) {
        throwTraceQueryError(503, { code: error.code, message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryExecutionError) {
        throwTraceQueryError(504, { code: error.code, message: error.message });
      }
      throw error;
    }
  },
});

if (AGGREGATE_TRACES.openapi) {
  AGGREGATE_TRACES.openapi.responses[400] = {
    description: 'Malformed JSON',
    content: { 'application/json': { schema: traceQueryMalformedBodyErrorSchema } },
  };
  AGGREGATE_TRACES.openapi.responses[413] = {
    description: 'Request body exceeds 256 KiB',
    content: { 'application/json': { schema: traceQueryBodyTooLargeErrorSchema } },
  };
  AGGREGATE_TRACES.openapi.responses[422] = {
    description: 'Structurally or semantically invalid trace aggregate query',
    content: { 'application/json': { schema: traceQueryValidationResponseSchema } },
  };
  AGGREGATE_TRACES.openapi.responses[501] = {
    description:
      "The configured observability store does not support trace aggregation, or an observability reader can't apply the request's tenant scope",
    content: {
      'application/json': {
        schema: z.union([traceAggregateUnsupportedErrorSchema, observabilityReaderUnsupportedErrorSchema]),
      },
    },
  };
  AGGREGATE_TRACES.openapi.responses[503] = {
    description: 'Trace aggregate query exceeded a bounded execution resource limit',
    content: { 'application/json': { schema: traceQueryResourceLimitErrorSchema } },
  };
  AGGREGATE_TRACES.openapi.responses[504] = {
    description: 'Trace aggregate query exceeded the configured database execution timeout',
    content: { 'application/json': { schema: traceQueryTimeoutErrorSchema } },
  };
}

// ============================================================================
// Span aggregate route
// ============================================================================

const spanAggregateUnsupportedErrorSchema = z
  .object({
    code: z.literal('SPAN_AGGREGATE_UNSUPPORTED'),
    message: z.string(),
  })
  .strict();

/** Never echoes caller input: only the predicate-complexity issue keeps its own fixed message. */
const spanAggregateValidationError: ValidationErrorHook = error => ({
  status: 422,
  body: {
    code: 'TRACE_QUERY_INVALID',
    message: 'The span aggregate query is invalid',
    issues: error.issues.map(issue => {
      const predicateTooComplex =
        issue.code === 'custom' && issue.message === coreStorage.TRACE_QUERY_PREDICATE_COMPLEXITY_MESSAGE;
      return {
        code: predicateTooComplex ? 'predicate_too_complex' : 'invalid_request',
        path: issue.path.map(part => (typeof part === 'symbol' ? String(part) : part)),
        message: predicateTooComplex
          ? coreStorage.TRACE_QUERY_PREDICATE_COMPLEXITY_MESSAGE
          : 'The value does not match the span-aggregate request contract',
      };
    }),
  },
});

export const AGGREGATE_SPANS = createNewRoute(NEW_ROUTE_DEFS.AGGREGATE_SPANS, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability',
    name: 'aggregate_spans',
    description: 'Aggregate spans (counts, durations, token usage), optionally grouped and bucketed over time.',
    requires: capabilities => capabilities.observability?.spanAggregate === true,
  },
  bodySchema: coreStorage.spanAggregateRequestSchema,
  responseSchema: coreStorage.spanAggregateResponseSchema,
  onValidationError: spanAggregateValidationError,
  maxBodySize: 256 * 1024,
  preserveHttpExceptions: true,
  isCoreSupported: supportsSpanAggregateCore,
  onUnsupportedCore: () =>
    throwTraceQueryError(501, {
      code: 'SPAN_AGGREGATE_UNSUPPORTED',
      message: 'Span aggregation requires a newer @mastra/core. Please upgrade.',
    }),
  handler: async ({
    mastra,
    requestContext,
    timeRange,
    where,
    groupBy,
    interval,
    measures,
    having,
    orderBy,
    limit,
  }) => {
    let plan;
    try {
      plan = coreStorage.planSpanAggregate(
        {
          timeRange,
          where,
          groupBy,
          interval,
          measures,
          having,
          orderBy,
          limit,
        },
        { scope: resolveTraceQueryScope(requestContext, 'SPAN_AGGREGATE_UNSUPPORTED') },
      );
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      throw error;
    }

    let observabilityStore: Awaited<ReturnType<typeof getObservabilityStore>>;
    try {
      observabilityStore = await getObservabilityStore(mastra);
      // `span-aggregate` covers every span query field that shipped before it, time to first
      // chunk included, so only time to first token and model/provider (as predicates, and as
      // dimensions or countDistinct fields) need a gate.
      assertObservabilitySpanAggregateSupported(observabilityStore);
      assertObservabilityTraceQueryTimeToFirstTokenSupported(observabilityStore, plan.where);
      assertObservabilitySpanQueryModelFieldsSupported(observabilityStore, plan.where);
      assertObservabilitySpanAggregateModelDimensionsSupported(observabilityStore, plan);
      assertObservabilitySpanQueryOutcomeFieldsSupported(observabilityStore, plan);
      assertObservabilityAggregateTimeToFirstMeasuresSupported(observabilityStore, plan);
      assertObservabilityTraceQueryTenantScopeSupported(observabilityStore, plan.scope);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 501) {
        throwTraceQueryError(501, { code: 'SPAN_AGGREGATE_UNSUPPORTED', message: error.message });
      }
      throw error;
    }

    try {
      return await observabilityStore.aggregateSpans(plan);
    } catch (error) {
      if (isTraceQueryUnsupportedError(error)) {
        throwTraceQueryError(501, { code: 'SPAN_AGGREGATE_UNSUPPORTED', message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryResourceLimitError) {
        throwTraceQueryError(503, { code: error.code, message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryExecutionError) {
        throwTraceQueryError(504, { code: error.code, message: error.message });
      }
      throw error;
    }
  },
});

if (AGGREGATE_SPANS.openapi) {
  AGGREGATE_SPANS.openapi.responses[400] = {
    description: 'Malformed JSON',
    content: { 'application/json': { schema: traceQueryMalformedBodyErrorSchema } },
  };
  AGGREGATE_SPANS.openapi.responses[413] = {
    description: 'Request body exceeds 256 KiB',
    content: { 'application/json': { schema: traceQueryBodyTooLargeErrorSchema } },
  };
  AGGREGATE_SPANS.openapi.responses[422] = {
    description: 'Structurally or semantically invalid span aggregate query',
    content: { 'application/json': { schema: traceQueryValidationResponseSchema } },
  };
  AGGREGATE_SPANS.openapi.responses[501] = {
    description:
      "The configured observability store does not support span aggregation, or an observability reader can't apply the request's tenant scope",
    content: {
      'application/json': {
        schema: z.union([spanAggregateUnsupportedErrorSchema, observabilityReaderUnsupportedErrorSchema]),
      },
    },
  };
  AGGREGATE_SPANS.openapi.responses[503] = {
    description: 'Span aggregate query exceeded a bounded execution resource limit',
    content: { 'application/json': { schema: traceQueryResourceLimitErrorSchema } },
  };
  AGGREGATE_SPANS.openapi.responses[504] = {
    description: 'Span aggregate query exceeded the configured database execution timeout',
    content: { 'application/json': { schema: traceQueryTimeoutErrorSchema } },
  };
}

// ============================================================================
// Span query route
// ============================================================================

const spanQueryUnsupportedErrorSchema = z
  .object({
    code: z.literal('SPAN_QUERY_UNSUPPORTED'),
    message: z.string(),
  })
  .strict();

const spanQueryValidationError: ValidationErrorHook = error => ({
  status: 422,
  body: {
    code: 'TRACE_QUERY_INVALID',
    message: 'The span query is invalid',
    issues: error.issues.map(issue => ({
      code: 'invalid_request',
      path: issue.path.map(part => (typeof part === 'symbol' ? String(part) : part)),
      message: issue.message,
    })),
  },
});

export const QUERY_SPANS = createNewRoute(NEW_ROUTE_DEFS.QUERY_SPANS, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability',
    name: 'query_spans',
    description: 'Search individual spans (model calls, tool calls, workflow steps) across traces.',
    requires: capabilities => capabilities.observability?.spanQuery === true,
  },
  bodySchema: coreStorage.spanQueryRequestSchema,
  responseSchema: coreStorage.spanQueryResponseSchema,
  onValidationError: spanQueryValidationError,
  maxBodySize: 256 * 1024,
  preserveHttpExceptions: true,
  isCoreSupported: supportsSpanQueryCore,
  onUnsupportedCore: () =>
    throwTraceQueryError(501, {
      code: 'SPAN_QUERY_UNSUPPORTED',
      message: 'Span queries require a newer @mastra/core. Please upgrade.',
    }),
  handler: async ({ mastra, requestContext, timeRange, where, orderBy, page, ...legacy }) => {
    if ('textSearch' in legacy && legacy.textSearch !== undefined) {
      throwTraceQueryError(501, {
        code: 'SPAN_QUERY_UNSUPPORTED',
        message: 'The experimental textSearch field is no longer supported',
      });
    }
    let plan;
    try {
      plan = coreStorage.planSpanQuery(
        { timeRange, where, orderBy, page },
        {
          scope: resolveTraceQueryScope(requestContext, 'SPAN_QUERY_UNSUPPORTED'),
          allowSpanDurationOrdering: true,
          allowSpanModelProviderOrdering: true,
        },
      );
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: 'The span query is invalid', issues: error.issues });
      }
      if (error instanceof coreStorage.TraceQueryCursorError) {
        throwTraceQueryError(error.code === 'TRACE_QUERY_CURSOR_CONFLICT' ? 409 : 400, {
          code: error.code,
          message: error.message,
        });
      }
      throw error;
    }

    let observabilityStore: Awaited<ReturnType<typeof getObservabilityStore>>;
    try {
      observabilityStore = await getObservabilityStore(mastra);
      assertObservabilitySpanQuerySupported(observabilityStore);
      assertObservabilitySpanDurationSortSupported(observabilityStore, plan.orderBy);
      assertObservabilitySpanModelProviderSortSupported(observabilityStore, plan.orderBy);
      assertObservabilitySpanQueryFieldsSupported(observabilityStore, plan.where);
      assertObservabilitySpanQueryModelFieldsSupported(observabilityStore, plan.where);
      assertObservabilitySpanQueryOutcomeFieldsSupported(observabilityStore, plan);
      assertObservabilityTraceQueryTimeToFirstChunkSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryTimeToFirstTokenSupported(observabilityStore, plan.where);
      assertObservabilityTraceQueryTimeToFirstChunkSortSupported(observabilityStore, plan.orderBy);
      assertObservabilityTraceQueryTimeToFirstTokenSortSupported(observabilityStore, plan.orderBy);
      assertObservabilityTraceQueryTenantScopeSupported(observabilityStore, plan.scope);
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: 'The span query is invalid', issues: error.issues });
      }
      if (error instanceof HTTPException && error.status === 501) {
        throwTraceQueryError(501, { code: 'SPAN_QUERY_UNSUPPORTED', message: error.message });
      }
      throw error;
    }

    try {
      return await observabilityStore.querySpans(plan);
    } catch (error) {
      if (isTraceQueryUnsupportedError(error)) {
        throwTraceQueryError(501, { code: 'SPAN_QUERY_UNSUPPORTED', message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryCursorError) {
        throwTraceQueryError(error.code === 'TRACE_QUERY_CURSOR_CONFLICT' ? 409 : 400, {
          code: error.code,
          message: error.message,
        });
      }
      if (error instanceof coreStorage.TraceQueryResourceLimitError) {
        throwTraceQueryError(503, { code: error.code, message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryExecutionError) {
        throwTraceQueryError(504, { code: error.code, message: error.message });
      }
      throw error;
    }
  },
});

if (QUERY_SPANS.openapi) {
  QUERY_SPANS.openapi.responses[400] = {
    description: 'Malformed JSON or malformed cursor',
    content: {
      'application/json': {
        schema: z.union([traceQueryMalformedBodyErrorSchema, traceQueryMalformedCursorErrorSchema]),
      },
    },
  };
  QUERY_SPANS.openapi.responses[409] = {
    description: 'Cursor does not match the normalized query',
    content: { 'application/json': { schema: traceQueryCursorConflictErrorSchema } },
  };
  QUERY_SPANS.openapi.responses[413] = {
    description: 'Request body exceeds 256 KiB',
    content: { 'application/json': { schema: traceQueryBodyTooLargeErrorSchema } },
  };
  QUERY_SPANS.openapi.responses[422] = {
    description: 'Structurally or semantically invalid span query',
    content: { 'application/json': { schema: traceQueryValidationResponseSchema } },
  };
  QUERY_SPANS.openapi.responses[501] = {
    description:
      "The configured observability store does not support span queries, or an observability reader can't apply the request's tenant scope",
    content: {
      'application/json': {
        schema: z.union([spanQueryUnsupportedErrorSchema, observabilityReaderUnsupportedErrorSchema]),
      },
    },
  };
  QUERY_SPANS.openapi.responses[503] = {
    description: 'Span query exceeded a bounded execution resource limit',
    content: { 'application/json': { schema: traceQueryResourceLimitErrorSchema } },
  };
  QUERY_SPANS.openapi.responses[504] = {
    description: 'Span query exceeded the configured database execution timeout',
    content: { 'application/json': { schema: traceQueryTimeoutErrorSchema } },
  };
}

export const GET_TRACE_QUERY_FIELDS = createNewRoute(NEW_ROUTE_DEFS.GET_TRACE_QUERY_FIELDS, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability',
    name: 'get_trace_query_fields',
    description: 'List the fields query_traces can filter and group on.',
    requires: capabilities => capabilities.observability?.traceQueryDiscovery === true,
  },
  bodySchema: coreStorage.getTraceQueryFieldsArgsSchema,
  responseSchema: coreStorage.getTraceQueryFieldsResponseSchema,
  onValidationError: traceQueryValidationError,
  maxBodySize: 256 * 1024,
  preserveHttpExceptions: true,
  isCoreSupported: supportsTraceQueryDiscoveryCore,
  onUnsupportedCore: throwTraceQueryDiscoveryCoreUnsupported,
  handler: async ({ mastra, requestContext, timeRange, predicateScope, search, limit }) => {
    const args = { timeRange, predicateScope, search, limit };
    const plan = coreStorage.planTraceQueryObservedFields(args, {
      scope: resolveTraceQueryScope(requestContext, 'TRACE_QUERY_DISCOVERY_UNSUPPORTED'),
    });
    let observabilityStore: Awaited<ReturnType<typeof getObservabilityStore>>;
    try {
      observabilityStore = await getObservabilityStore(mastra);
      assertObservabilityTraceQueryDiscoverySupported(observabilityStore);
      assertObservabilityTraceQueryTenantScopeSupported(observabilityStore, plan.scope);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 501) {
        throwTraceQueryError(501, { code: 'TRACE_QUERY_DISCOVERY_UNSUPPORTED', message: error.message });
      }
      throw error;
    }

    try {
      const observed = await observabilityStore.getTraceQueryObservedFields(plan);
      const canonicalFields = coreStorage
        .getTraceQueryCanonicalFieldDescriptors(predicateScope, search)
        .filter(
          field =>
            predicateScope !== 'trace' ||
            field.path !== 'durationMs' ||
            supportsObservabilityTraceQueryRootDuration(observabilityStore),
        )
        .filter(field => supportsObservabilityTraceQueryContextField(observabilityStore, field.path))
        .filter(
          field =>
            field.path !== 'timeToFirstChunkMs' || supportsObservabilityTraceQueryTimeToFirstChunk(observabilityStore),
        )
        .filter(
          field =>
            field.path !== 'timeToFirstTokenMs' || supportsObservabilityTraceQueryTimeToFirstToken(observabilityStore),
        )
        .filter(
          field =>
            predicateScope !== 'trace' || supportsObservabilityTraceQueryRootSpanField(observabilityStore, field.path),
        )
        .filter(
          field =>
            !isObservabilityOutcomeField(field.path) ||
            supportsObservabilityTraceQueryOutcomeFields(observabilityStore),
        );
      // Older Core's strict response schema has no `aggregate` key, so only send it when Core can describe it.
      const describesAggregate =
        predicateScope === 'trace' &&
        supportsTraceAggregateCore() &&
        coreStorage.traceAggregateDiscoverySchema !== undefined &&
        supportsObservabilityTraceAggregate(observabilityStore);
      return {
        canonicalFields,
        ...observed,
        ...(describesAggregate && {
          aggregate: {
            dimensions: coreStorage
              .getTraceAggregateDimensionDescriptors()
              .filter(dimension => supportsObservabilityTraceQueryRootSpanField(observabilityStore, dimension.path))
              .filter(
                dimension =>
                  !isObservabilityOutcomeField(dimension.path) ||
                  supportsObservabilityTraceQueryOutcomeFields(observabilityStore),
              ),
            measures: filterObservabilityAggregateMeasureDescriptors(
              observabilityStore,
              coreStorage.getTraceAggregateMeasureDescriptors(),
            ),
          },
        }),
      };
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryResourceLimitError) {
        throwTraceQueryError(503, { code: error.code, message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryExecutionError) {
        throwTraceQueryError(504, { code: error.code, message: error.message });
      }
      throw error;
    }
  },
});

export const GET_TRACE_QUERY_VALUES = createNewRoute(NEW_ROUTE_DEFS.GET_TRACE_QUERY_VALUES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability',
    name: 'get_trace_query_values',
    description: 'List values seen for one trace query field, to build query_traces filters.',
    requires: capabilities => capabilities.observability?.traceQueryDiscovery === true,
  },
  bodySchema: coreStorage.getTraceQueryValuesArgsSchema,
  responseSchema: coreStorage.getTraceQueryValuesResponseSchema,
  onValidationError: traceQueryValidationError,
  maxBodySize: 256 * 1024,
  preserveHttpExceptions: true,
  isCoreSupported: supportsTraceQueryDiscoveryCore,
  onUnsupportedCore: throwTraceQueryDiscoveryCoreUnsupported,
  handler: async ({ mastra, requestContext, timeRange, predicateScope, path, search, limit }) => {
    const plan = coreStorage.planTraceQueryValues(
      { timeRange, predicateScope, path, search, limit },
      { scope: resolveTraceQueryScope(requestContext, 'TRACE_QUERY_DISCOVERY_UNSUPPORTED') },
    );
    let observabilityStore: Awaited<ReturnType<typeof getObservabilityStore>>;
    try {
      observabilityStore = await getObservabilityStore(mastra);
      assertObservabilityTraceQueryDiscoverySupported(observabilityStore);
      assertObservabilityTraceQueryTenantScopeSupported(observabilityStore, plan.scope);
      assertObservabilityTraceQueryRootSpanValuesSupported(observabilityStore, plan);
      assertObservabilityTraceQueryOutcomeFieldsSupported(observabilityStore, plan);
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      if (error instanceof HTTPException && error.status === 501) {
        throwTraceQueryError(501, { code: 'TRACE_QUERY_DISCOVERY_UNSUPPORTED', message: error.message });
      }
      throw error;
    }

    try {
      return await observabilityStore.getTraceQueryValues(plan);
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryResourceLimitError) {
        throwTraceQueryError(503, { code: error.code, message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryExecutionError) {
        throwTraceQueryError(504, { code: error.code, message: error.message });
      }
      throw error;
    }
  },
});

for (const route of [GET_TRACE_QUERY_FIELDS, GET_TRACE_QUERY_VALUES]) {
  if (!route.openapi) continue;
  route.openapi.responses[413] = {
    description: 'Request body exceeds 256 KiB',
    content: { 'application/json': { schema: traceQueryBodyTooLargeErrorSchema } },
  };
  route.openapi.responses[422] = {
    description: 'Structurally or semantically invalid trace-query discovery request',
    content: { 'application/json': { schema: traceQueryValidationResponseSchema } },
  };
  route.openapi.responses[501] = {
    description:
      "The installed Core or configured observability store does not support trace-query discovery, or an observability reader can't apply the request's tenant scope",
    content: {
      'application/json': {
        schema: z.union([traceQueryDiscoveryUnsupportedErrorSchema, observabilityReaderUnsupportedErrorSchema]),
      },
    },
  };
  route.openapi.responses[503] = {
    description: 'Trace-query discovery exceeded the configured database resource limit',
    content: { 'application/json': { schema: traceQueryResourceLimitErrorSchema } },
  };
  route.openapi.responses[504] = {
    description: 'Trace-query discovery exceeded the configured database execution timeout',
    content: { 'application/json': { schema: traceQueryTimeoutErrorSchema } },
  };
}

export const QUERY_THREADS = createNewRoute(NEW_ROUTE_DEFS.QUERY_THREADS, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability',
    name: 'query_threads',
    description: 'Search conversation threads by the traces recorded in them.',
    requires: capabilities => capabilities.observability?.threadQuery === true,
  },
  // Preserve legacy schemas/exports for old clients and independently upgraded packages.
  // On old core, recognize new requests only to return a structured capability error.
  bodySchema: z.union([
    coreStorage.threadQueryRequestSchema ?? z.object({ timeRange: z.unknown() }).passthrough(),
    coreStorage.queryThreadsInputSchema,
  ]),
  responseSchema: coreStorage.threadQueryResponseSchema
    ? z.union([coreStorage.threadQueryResponseSchema, coreStorage.queryThreadsResultSchema])
    : coreStorage.queryThreadsResultSchema,
  onValidationError: traceQueryValidationError,
  maxBodySize: 256 * 1024,
  preserveHttpExceptions: true,
  onUnsupportedCore: () =>
    throwTraceQueryError(501, {
      code: 'TRACE_QUERY_UNSUPPORTED',
      message: 'Thread queries require a newer @mastra/core with observability thread-query support. Please upgrade.',
    }),
  handler: async params => {
    const { mastra, requestContext } = params;
    const rowsRequest = 'timeRange' in params;
    if (rowsRequest && typeof coreStorage.planThreadRowsQuery !== 'function') {
      throwTraceQueryError(501, {
        code: 'TRACE_QUERY_UNSUPPORTED',
        message: 'Thread rows require a newer @mastra/core. Please upgrade.',
      });
    }
    let plan;
    try {
      const options = { scope: resolveTraceQueryScope(requestContext) };
      plan = rowsRequest
        ? coreStorage.planThreadRowsQuery(
            { timeRange: params.timeRange, where: params.where, page: params.page, orderBy: params.orderBy },
            options,
          )
        : coreStorage.planThreadQuery({ traces: params.traces, where: params.where, page: params.page }, options);
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      if (error instanceof coreStorage.TraceQueryCursorError) {
        throwTraceQueryError(error.code === 'TRACE_QUERY_CURSOR_CONFLICT' ? 409 : 400, {
          code: error.code,
          message: error.message,
        });
      }
      throw error;
    }

    let observabilityStore: Awaited<ReturnType<typeof getObservabilityStore>>;
    try {
      observabilityStore = await getObservabilityStore(mastra);
      assertObservabilityThreadQuerySupported(observabilityStore);
      if (plan.result === 'threadRows') {
        if (!observabilityStore.getFeatures()?.includes('thread-query-rows')) {
          throwTraceQueryError(501, {
            code: 'TRACE_QUERY_UNSUPPORTED',
            message: 'Thread rows require an updated observability storage adapter. Please upgrade.',
          });
        }
        // Thread rows shipped with time to first chunk, so only time to first token needs a gate.
        assertObservabilityTraceQueryTimeToFirstTokenSupported(observabilityStore, plan.where);
      } else {
        assertObservabilityTraceQueryRootDurationSupported(observabilityStore, plan.traces.where);
        assertObservabilityTraceQueryContextFieldsSupported(observabilityStore, plan.traces.where);
        assertObservabilityTraceQueryTimeToFirstChunkSupported(observabilityStore, plan.traces.where);
        assertObservabilityTraceQueryTimeToFirstTokenSupported(observabilityStore, plan.traces.where);
        assertObservabilityTraceQueryRootDurationSupported(observabilityStore, plan.where);
        assertObservabilityTraceQueryContextFieldsSupported(observabilityStore, plan.where);
        assertObservabilityTraceQueryTimeToFirstChunkSupported(observabilityStore, plan.where);
        assertObservabilityTraceQueryTimeToFirstTokenSupported(observabilityStore, plan.where);
        assertObservabilityTraceQueryRootSpanFieldsSupported(observabilityStore, plan.traces);
        assertObservabilityTraceQueryRootSpanFieldsSupported(observabilityStore, plan);
        assertObservabilityTraceQueryOutcomeFieldsSupported(observabilityStore, plan.traces);
        assertObservabilityTraceQueryOutcomeFieldsSupported(observabilityStore, plan);
      }
      assertObservabilityTraceQueryTenantScopeSupported(observabilityStore, plan.scope);
    } catch (error) {
      if (error instanceof coreStorage.TraceQueryValidationError) {
        throwTraceQueryError(422, { code: error.code, message: error.message, issues: error.issues });
      }
      if (error instanceof HTTPException && error.status === 501) {
        throwTraceQueryError(501, { code: 'TRACE_QUERY_UNSUPPORTED', message: error.message });
      }
      throw error;
    }

    try {
      return await observabilityStore.queryThreads(plan);
    } catch (error) {
      if (
        typeof coreStorage.TraceQueryResourceLimitError === 'function' &&
        error instanceof coreStorage.TraceQueryResourceLimitError
      ) {
        throwTraceQueryError(503, { code: error.code, message: error.message });
      }
      if (error instanceof coreStorage.TraceQueryExecutionError) {
        throwTraceQueryError(504, { code: error.code, message: error.message });
      }
      throw error;
    }
  },
});

if (QUERY_THREADS.openapi) {
  QUERY_THREADS.openapi.responses[400] = {
    description: 'Malformed JSON or malformed cursor',
    content: {
      'application/json': {
        schema: z.union([traceQueryMalformedBodyErrorSchema, traceQueryMalformedCursorErrorSchema]),
      },
    },
  };
  QUERY_THREADS.openapi.responses[409] = {
    description: 'Cursor does not match the normalized query',
    content: { 'application/json': { schema: traceQueryCursorConflictErrorSchema } },
  };
  QUERY_THREADS.openapi.responses[413] = {
    description: 'Request body exceeds 256 KiB',
    content: { 'application/json': { schema: traceQueryBodyTooLargeErrorSchema } },
  };
  QUERY_THREADS.openapi.responses[422] = {
    description: 'Structurally or semantically invalid thread query',
    content: { 'application/json': { schema: traceQueryValidationResponseSchema } },
  };
  QUERY_THREADS.openapi.responses[501] = {
    description:
      "The configured observability store does not support thread queries, or an observability reader can't apply the request's tenant scope",
    content: {
      'application/json': {
        schema: z.union([traceQueryUnsupportedErrorSchema, observabilityReaderUnsupportedErrorSchema]),
      },
    },
  };
  QUERY_THREADS.openapi.responses[503] = {
    description: 'Thread query exceeded the database resource limit',
    content: { 'application/json': { schema: traceQueryResourceLimitErrorSchema } },
  };
  QUERY_THREADS.openapi.responses[504] = {
    description: 'Thread query exceeded the configured database execution timeout',
    content: { 'application/json': { schema: traceQueryTimeoutErrorSchema } },
  };
}

// ============================================================================
// Log Routes
// ============================================================================

export const LIST_LOGS = createNewRoute(NEW_ROUTE_DEFS.LIST_LOGS, {
  reader: true,
  mcp: {
    toolset: 'observability',
    name: 'list_logs',
    description: 'List log records, newest first. Filter by level, trace, entity, or time range.',
    requires: capabilities => capabilities.observability?.logs === true,
  },
  queryParamSchema: createObservabilityListQuerySchema(logsFilterSchema, logsOrderBySchema),
  responseSchema: listLogsResponseSchema,
  handler: async ({ mastra, mode, after, limit, ...params }) => {
    const filters = pickParams(logsFilterSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);

    if (mode === 'delta') {
      assertObservabilityDeltaSupported(observabilityStore, OBSERVABILITY_LIST_ENDPOINTS.logs);
      return await observabilityStore.listLogs({
        mode,
        filters,
        after: typeof after === 'string' ? after : undefined,
        limit,
      });
    }

    const pagination = pickParams(paginationArgsSchema, params);
    const orderBy = pickParams(logsOrderBySchema, params);
    return await observabilityStore.listLogs(
      mode === 'page' ? { mode, filters, pagination, orderBy } : { filters, pagination, orderBy },
    );
  },
});

// ============================================================================
// Score Routes
// ============================================================================

export const LIST_SCORES = createNewRoute(NEW_ROUTE_DEFS.LIST_SCORES, {
  reader: true,
  mcp: {
    toolset: 'observability_analytics',
    name: 'list_scores',
    description: 'List scorer results, newest first. Filter by scorer, trace, entity, or time range.',
    requires: capabilities => capabilities.scores.list,
  },
  queryParamSchema: createObservabilityListQuerySchema(scoresFilterSchema, scoresOrderBySchema),
  responseSchema: obsListScoresResponseSchema,
  handler: async ({ mastra, mode, after, limit, ...params }) => {
    const filters = pickParams(scoresFilterSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);

    if (mode === 'delta') {
      assertObservabilityDeltaSupported(observabilityStore, OBSERVABILITY_LIST_ENDPOINTS.scores);
      return await observabilityStore.listScores({
        mode,
        filters,
        after: typeof after === 'string' ? after : undefined,
        limit,
      });
    }

    const pagination = pickParams(paginationArgsSchema, params);
    const orderBy = pickParams(scoresOrderBySchema, params);
    return await observabilityStore.listScores(
      mode === 'page' ? { mode, filters, pagination, orderBy } : { filters, pagination, orderBy },
    );
  },
});

export const CREATE_SCORE = createNewRoute(NEW_ROUTE_DEFS.CREATE_SCORE, {
  bodySchema: createScoreBodySchema,
  responseSchema: createScoreResponseSchema,
  preserveHttpExceptions: true,
  handler: async ({ mastra, requestContext, score, contextMode }) => {
    const observabilityStore = await getObservabilityStore(mastra);
    const context = await resolveSignalContext(observabilityStore, requestContext, score, contextMode);
    const scoreId = score.scoreId ?? generateSignalId();
    const timestamp = score.timestamp === undefined ? new Date() : new Date(score.timestamp);
    const record = { ...score, ...context, scoreId, timestamp };
    await observabilityStore.createScore({ score: record });
    await exportPersistedEvent(mastra, persistedScoreEvent(record));
    return {
      success: true,
      data: { scoreId, traceId: score.traceId, spanId: score.spanId ?? null, timestamp: timestamp.toISOString() },
    };
  },
});

export const DELETE_SCORES = createNewRoute(NEW_ROUTE_DEFS.DELETE_SCORES, {
  bodySchema: deleteScoresArgsSchema,
  responseSchema: deleteScoresResponseSchema,
  preserveHttpExceptions: true,
  handler: async ({ mastra, ...params }) => {
    refuseWithObservabilityReader(mastra, NEW_ROUTE_DEFS.DELETE_SCORES);
    if (!coreFeatures.has('observability-signal-deletion')) {
      throw new HTTPException(501, {
        message: 'Score deletion requires a newer @mastra/core with observability signal deletion support.',
      });
    }
    const args = pickParams(deleteScoresArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    await observabilityStore.deleteScores(args);
    return { success: true };
  },
});

export const GET_SCORE = createNewRoute(NEW_ROUTE_DEFS.GET_SCORE, {
  reader: true,
  pathParamSchema: z.object({ scoreId: z.string() }),
  responseSchema: z.object({ score: scoreRecordSchema.nullable() }),
  handler: async ({ mastra, scoreId }) => {
    const observabilityStore = await getObservabilityStore(mastra);
    const score = await observabilityStore.getScoreById(scoreId);
    return { score: score ?? null };
  },
});

export const GET_SCORE_AGGREGATE = createNewRoute(NEW_ROUTE_DEFS.GET_SCORE_AGGREGATE, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_scores',
    description: 'Aggregate scorer results. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.scores.analyze,
  },
  bodySchema: getScoreAggregateArgsSchema,
  responseSchema: getScoreAggregateResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getScoreAggregateArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getScoreAggregate(args);
  },
});

export const GET_SCORE_BREAKDOWN = createNewRoute(NEW_ROUTE_DEFS.GET_SCORE_BREAKDOWN, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_scores',
    description: 'Aggregate scorer results. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.scores.analyze,
  },
  bodySchema: getScoreBreakdownArgsSchema,
  responseSchema: getScoreBreakdownResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getScoreBreakdownArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getScoreBreakdown(args);
  },
});

export const GET_SCORE_TIME_SERIES = createNewRoute(NEW_ROUTE_DEFS.GET_SCORE_TIME_SERIES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_scores',
    description: 'Aggregate scorer results. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.scores.analyze,
  },
  bodySchema: getScoreTimeSeriesArgsSchema,
  responseSchema: getScoreTimeSeriesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getScoreTimeSeriesArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getScoreTimeSeries(args);
  },
});

export const GET_SCORE_PERCENTILES = createNewRoute(NEW_ROUTE_DEFS.GET_SCORE_PERCENTILES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_scores',
    description: 'Aggregate scorer results. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.scores.analyze,
  },
  bodySchema: getScorePercentilesArgsSchema,
  responseSchema: getScorePercentilesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getScorePercentilesArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getScorePercentiles(args);
  },
});

// ============================================================================
// Feedback Routes
// ============================================================================

export const GET_FEEDBACK = createNewRoute(NEW_ROUTE_DEFS.GET_FEEDBACK, {
  reader: true,
  pathParamSchema: z.object({ feedbackId: z.string() }),
  responseSchema: z.object({ feedback: feedbackResponseSchema.nullable() }),
  handler: async ({ mastra, requestContext, request, feedbackId }) => {
    const observabilityStore = await getObservabilityStore(mastra);
    if (typeof observabilityStore.getFeedbackById !== 'function') {
      throw new HTTPException(501, {
        message: 'This storage provider does not support single-feedback reads; please upgrade @mastra/core.',
      });
    }
    const feedback = await observabilityStore.getFeedbackById(feedbackId);
    if (!feedback) return { feedback: null };
    const authors = await prepareAuthorEnrichment(
      mastra,
      requestContext,
      [feedback.feedbackUserId],
      isStudioClientTypeHeader(request?.headers.get(MASTRA_CLIENT_TYPE_HEADER) ?? undefined),
    );
    const author = feedback.feedbackUserId ? authors?.get(feedback.feedbackUserId) : undefined;
    return { feedback: author ? { ...feedback, author } : feedback };
  },
});

export const LIST_FEEDBACK = createNewRoute(NEW_ROUTE_DEFS.LIST_FEEDBACK, {
  reader: true,
  mcp: {
    toolset: 'observability_analytics',
    name: 'list_feedback',
    description: 'List user feedback, newest first. Filter by trace, entity, or time range.',
    requires: capabilities => capabilities.observability?.feedback === true,
  },
  queryParamSchema: createObservabilityListQuerySchema(feedbackFilterSchema, feedbackOrderBySchema),
  responseSchema: listFeedbackResponseSchema,
  handler: async ({ mastra, requestContext, request, mode, after, limit, ...params }) => {
    const filters = pickParams(feedbackFilterSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);

    if (mode === 'delta') {
      assertObservabilityDeltaSupported(observabilityStore, OBSERVABILITY_LIST_ENDPOINTS.feedback);
    }
    const pagination = pickParams(paginationArgsSchema, params);
    const orderBy = pickParams(feedbackOrderBySchema, params);
    const result = await observabilityStore.listFeedback(
      mode === 'delta'
        ? { mode, filters, after: typeof after === 'string' ? after : undefined, limit }
        : mode === 'page'
          ? { mode, filters, pagination, orderBy }
          : { filters, pagination, orderBy },
    );
    const authors = await prepareAuthorEnrichment(
      mastra,
      requestContext,
      result.feedback.map(record => record.feedbackUserId),
      isStudioClientTypeHeader(request?.headers.get(MASTRA_CLIENT_TYPE_HEADER) ?? undefined),
    );
    return {
      ...result,
      feedback: result.feedback.map(record => {
        const author = record.feedbackUserId ? authors?.get(record.feedbackUserId) : undefined;
        return author ? { ...record, author } : record;
      }),
    };
  },
});

export const CREATE_FEEDBACK = createNewRoute(NEW_ROUTE_DEFS.CREATE_FEEDBACK, {
  bodySchema: createFeedbackBodySchema,
  responseSchema: createFeedbackResponseSchema,
  preserveHttpExceptions: true,
  handler: async ({ mastra, requestContext, feedback, contextMode }) => {
    const user = requestContext.get(MASTRA_USER_KEY);
    const authenticatedId = user && typeof user === 'object' && 'id' in user ? user.id : undefined;
    const observabilityStore = await getObservabilityStore(mastra);
    const context = await resolveSignalContext(observabilityStore, requestContext, feedback, contextMode);
    const feedbackId = feedback.feedbackId ?? generateSignalId();
    const timestamp = feedback.timestamp === undefined ? new Date() : new Date(feedback.timestamp);
    const record = {
      ...feedback,
      ...context,
      feedbackUserId:
        typeof authenticatedId === 'string' && authenticatedId.trim().length > 0
          ? authenticatedId
          : (feedback.feedbackUserId ?? null),
      feedbackId,
      timestamp,
      reviewStatus: feedback.reviewStatus ?? 'needs-review',
    };
    await observabilityStore.createFeedback({ feedback: record, onConflict: 'ignore' });
    // New adapters can ignore a duplicate POST. Older packages retain their existing create behavior.
    const stored = getObservabilityStorageCapabilities(observabilityStore).feedbackReplacement
      ? await observabilityStore.getFeedbackById(feedbackId)
      : null;
    if (
      stored &&
      ((stored.organizationId ?? null) !== (record.organizationId ?? null) ||
        (stored.resourceId ?? null) !== (record.resourceId ?? null))
    ) {
      throw new HTTPException(404, { message: 'Feedback not found' });
    }
    if (stored && stored.traceId !== record.traceId) {
      throw new HTTPException(409, { message: 'Feedback already exists for a different trace' });
    }
    const accepted = { ...(stored ?? record), feedbackId };
    // Re-notify exporters on retries, using accepted values and identity rather than the discarded request.
    await exportPersistedEvent(mastra, persistedFeedbackEvent(accepted));
    return {
      success: true,
      data: {
        feedbackId: accepted.feedbackId,
        traceId: record.traceId,
        spanId: accepted.spanId ?? null,
        timestamp: accepted.timestamp.toISOString(),
      },
    };
  },
});

export const REPLACE_FEEDBACK = createNewRoute(NEW_ROUTE_DEFS.REPLACE_FEEDBACK, {
  pathParamSchema: z.object({ feedbackId: z.string() }),
  bodySchema: replaceFeedbackBodySchema,
  responseSchema: createFeedbackResponseSchema,
  preserveHttpExceptions: true,
  handler: async ({ mastra, requestContext, feedbackId: pathId, feedback, contextMode }) => {
    refuseWithObservabilityReader(mastra, NEW_ROUTE_DEFS.REPLACE_FEEDBACK);
    if (pathId !== feedback.feedbackId) throw new HTTPException(400, { message: 'URL and body feedbackId must match' });
    const user = requestContext.get(MASTRA_USER_KEY);
    const authenticatedId = user && typeof user === 'object' && 'id' in user ? user.id : undefined;
    const observabilityStore = await getObservabilityStore(mastra);
    if (!getObservabilityStorageCapabilities(observabilityStore).feedbackReplacement) {
      throw new HTTPException(501, {
        message: 'Feedback replacement requires a supported storage adapter and @mastra/core version',
      });
    }
    const context = await resolveSignalContext(observabilityStore, requestContext, feedback, contextMode);
    const feedbackId = feedback.feedbackId;
    const timestamp = new Date(feedback.timestamp);
    const record = {
      ...feedback,
      ...context,
      feedbackUserId:
        typeof authenticatedId === 'string' && authenticatedId.trim().length > 0
          ? authenticatedId
          : (feedback.feedbackUserId ?? null),
      feedbackId,
      timestamp,
      reviewStatus: feedback.reviewStatus ?? 'needs-review',
    };
    const existing = await observabilityStore.getFeedbackById(feedbackId);
    if (existing) {
      if (
        (existing.organizationId ?? null) !== (record.organizationId ?? null) ||
        (existing.resourceId ?? null) !== (record.resourceId ?? null)
      ) {
        throw new HTTPException(404, { message: 'Feedback not found' });
      }
      if (existing.traceId !== record.traceId || existing.timestamp.getTime() !== timestamp.getTime()) {
        throw new HTTPException(409, {
          message: 'Feedback replacement must preserve the original traceId and timestamp',
        });
      }
    }
    try {
      await observabilityStore.replaceFeedback({ feedback: record });
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'id' in error &&
        error.id === 'OBSERVABILITY_FEEDBACK_IDENTITY_CONFLICT'
      ) {
        // Another writer can establish the identity after the pre-read. Preserve the same HTTP contract.
        const current = await observabilityStore.getFeedbackById(feedbackId);
        if (
          current &&
          ((current.organizationId ?? null) !== (record.organizationId ?? null) ||
            (current.resourceId ?? null) !== (record.resourceId ?? null))
        ) {
          throw new HTTPException(404, { message: 'Feedback not found' });
        }
        throw new HTTPException(409, {
          message: 'Feedback replacement must preserve the original traceId and timestamp',
        });
      }
      throw error;
    }
    const event = persistedFeedbackEvent(record);
    await exportPersistedEvent(mastra, {
      type: 'feedback_replacement',
      feedback: { ...event.feedback, traceId: record.traceId },
    });
    return {
      success: true,
      data: {
        feedbackId,
        traceId: feedback.traceId,
        spanId: feedback.spanId ?? null,
        timestamp: timestamp.toISOString(),
      },
    };
  },
});

export const DELETE_FEEDBACK = createNewRoute(NEW_ROUTE_DEFS.DELETE_FEEDBACK, {
  bodySchema: deleteFeedbackArgsSchema,
  responseSchema: deleteFeedbackResponseSchema,
  preserveHttpExceptions: true,
  handler: async ({ mastra, ...params }) => {
    refuseWithObservabilityReader(mastra, NEW_ROUTE_DEFS.DELETE_FEEDBACK);
    if (!coreFeatures.has('observability-signal-deletion')) {
      throw new HTTPException(501, {
        message: 'Feedback deletion requires a newer @mastra/core with observability signal deletion support.',
      });
    }
    const args = pickParams(deleteFeedbackArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    await observabilityStore.deleteFeedback(args);
    return { success: true };
  },
});

export const UPDATE_FEEDBACK_REVIEW_STATUS = createNewRoute(NEW_ROUTE_DEFS.UPDATE_FEEDBACK_REVIEW_STATUS, {
  pathParamSchema: z.object({ feedbackId: z.string() }),
  bodySchema: z.object({ reviewStatus: feedbackReviewStatusSchema }),
  responseSchema: feedbackRecordSchema,
  preserveHttpExceptions: true,
  handler: async ({ mastra, requestContext, feedbackId, reviewStatus }) => {
    refuseWithObservabilityReader(mastra, NEW_ROUTE_DEFS.UPDATE_FEEDBACK_REVIEW_STATUS);
    const observabilityStore = await getObservabilityStore(mastra);
    if (
      typeof observabilityStore.getFeedbackById !== 'function' ||
      typeof observabilityStore.updateFeedbackReviewStatus !== 'function'
    ) {
      throw new HTTPException(501, {
        message: 'Feedback review updates require a supported storage adapter and @mastra/core version',
      });
    }
    const existing = await observabilityStore.getFeedbackById(feedbackId);
    // In OSS, organizationId is correlation metadata, not an authorization scope.
    // Its presence in request context must not restrict this review update.
    const resourceId = requestContext.get(MASTRA_RESOURCE_ID_KEY);
    if (!existing || (typeof resourceId === 'string' && resourceId && existing.resourceId !== resourceId)) {
      throw new HTTPException(404, { message: 'Feedback not found' });
    }
    const updated = await observabilityStore.updateFeedbackReviewStatus({ feedbackId, reviewStatus });
    await exportPersistedEvent(mastra, {
      type: 'feedback_review_status',
      feedback: { feedbackId, reviewStatus },
    });
    return updated;
  },
});

export const GET_FEEDBACK_AGGREGATE = createNewRoute(NEW_ROUTE_DEFS.GET_FEEDBACK_AGGREGATE, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_feedback',
    description: 'Aggregate user feedback. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.observability?.feedback === true,
  },
  bodySchema: getFeedbackAggregateArgsSchema,
  responseSchema: getFeedbackAggregateResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getFeedbackAggregateArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getFeedbackAggregate(args);
  },
});

export const GET_FEEDBACK_BREAKDOWN = createNewRoute(NEW_ROUTE_DEFS.GET_FEEDBACK_BREAKDOWN, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_feedback',
    description: 'Aggregate user feedback. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.observability?.feedback === true,
  },
  bodySchema: getFeedbackBreakdownArgsSchema,
  responseSchema: getFeedbackBreakdownResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getFeedbackBreakdownArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getFeedbackBreakdown(args);
  },
});

export const GET_FEEDBACK_TIME_SERIES = createNewRoute(NEW_ROUTE_DEFS.GET_FEEDBACK_TIME_SERIES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_feedback',
    description: 'Aggregate user feedback. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.observability?.feedback === true,
  },
  bodySchema: getFeedbackTimeSeriesArgsSchema,
  responseSchema: getFeedbackTimeSeriesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getFeedbackTimeSeriesArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getFeedbackTimeSeries(args);
  },
});

export const GET_FEEDBACK_PERCENTILES = createNewRoute(NEW_ROUTE_DEFS.GET_FEEDBACK_PERCENTILES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_feedback',
    description: 'Aggregate user feedback. op: aggregate, breakdown, timeseries, percentiles.',
    requires: capabilities => capabilities.observability?.feedback === true,
  },
  bodySchema: getFeedbackPercentilesArgsSchema,
  responseSchema: getFeedbackPercentilesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getFeedbackPercentilesArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getFeedbackPercentiles(args);
  },
});

// ============================================================================
// Metrics Routes
// ============================================================================

export const LIST_METRICS = createNewRoute(NEW_ROUTE_DEFS.LIST_METRICS, {
  reader: true,
  queryParamSchema: createObservabilityListQuerySchema(metricsFilterSchema, metricsOrderBySchema),
  responseSchema: listMetricsResponseSchema,
  handler: async ({ mastra, mode, after, limit, ...params }) => {
    const filters = pickParams(metricsFilterSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);

    if (mode === 'delta') {
      assertObservabilityDeltaSupported(observabilityStore, OBSERVABILITY_LIST_ENDPOINTS.metrics);
      return await observabilityStore.listMetrics({
        mode,
        filters,
        after: typeof after === 'string' ? after : undefined,
        limit,
      });
    }

    const pagination = pickParams(paginationArgsSchema, params);
    const orderBy = pickParams(metricsOrderBySchema, params);
    return await observabilityStore.listMetrics(
      mode === 'page' ? { mode, filters, pagination, orderBy } : { filters, pagination, orderBy },
    );
  },
});

export const GET_METRIC_AGGREGATE = createNewRoute(NEW_ROUTE_DEFS.GET_METRIC_AGGREGATE, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_metrics',
    description:
      'Aggregate metrics (tokens, cost, latency, counts). op: aggregate (one value), breakdown (grouped by labels), timeseries (bucketed over time), percentiles.',
    requires: capabilities => capabilities.observability?.metrics === true,
  },
  bodySchema: getMetricAggregateArgsSchema,
  responseSchema: getMetricAggregateResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getMetricAggregateArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getMetricAggregate(args);
  },
});

export const GET_METRIC_BREAKDOWN = createNewRoute(NEW_ROUTE_DEFS.GET_METRIC_BREAKDOWN, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_metrics',
    description:
      'Aggregate metrics (tokens, cost, latency, counts). op: aggregate (one value), breakdown (grouped by labels), timeseries (bucketed over time), percentiles.',
    requires: capabilities => capabilities.observability?.metrics === true,
  },
  bodySchema: getMetricBreakdownArgsSchema,
  responseSchema: getMetricBreakdownResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getMetricBreakdownArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getMetricBreakdown(args);
  },
});

export const GET_METRIC_TIME_SERIES = createNewRoute(NEW_ROUTE_DEFS.GET_METRIC_TIME_SERIES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_metrics',
    description:
      'Aggregate metrics (tokens, cost, latency, counts). op: aggregate (one value), breakdown (grouped by labels), timeseries (bucketed over time), percentiles.',
    requires: capabilities => capabilities.observability?.metrics === true,
  },
  bodySchema: getMetricTimeSeriesArgsSchema,
  responseSchema: getMetricTimeSeriesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getMetricTimeSeriesArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getMetricTimeSeries(args);
  },
});

export const GET_METRIC_PERCENTILES = createNewRoute(NEW_ROUTE_DEFS.GET_METRIC_PERCENTILES, {
  reader: true,
  queryParamSchema: noQueryParams,
  mcp: {
    toolset: 'observability_analytics',
    name: 'analyze_metrics',
    description:
      'Aggregate metrics (tokens, cost, latency, counts). op: aggregate (one value), breakdown (grouped by labels), timeseries (bucketed over time), percentiles.',
    requires: capabilities => capabilities.observability?.metrics === true,
  },
  bodySchema: getMetricPercentilesArgsSchema,
  responseSchema: getMetricPercentilesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = pickParams(getMetricPercentilesArgsSchema, params);
    const observabilityStore = await getObservabilityStore(mastra);
    return await observabilityStore.getMetricPercentiles(args);
  },
});

// ============================================================================
// Discovery Routes
// ============================================================================

export const GET_METRIC_NAMES = createNewRoute(NEW_ROUTE_DEFS.GET_METRIC_NAMES, {
  reader: true,
  mcp: {
    toolset: 'observability_analytics',
    name: 'list_metric_names',
    description:
      "List metric names; with metricName, its label keys; with metricName and labelKey, that label's values.",
    requires: capabilities => capabilities.observability?.discovery.metrics === true,
  },
  queryParamSchema: wrapSchemaForQueryParams(getMetricNamesArgsSchema.partial()),
  responseSchema: getMetricNamesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = getMetricNamesArgsSchema.parse(pickParams(getMetricNamesArgsSchema, params));
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getMetricNames(args), { names: [] });
  },
});

export const GET_METRIC_LABEL_KEYS = createNewRoute(NEW_ROUTE_DEFS.GET_METRIC_LABEL_KEYS, {
  reader: true,
  mcp: {
    toolset: 'observability_analytics',
    name: 'list_metric_names',
    description:
      "List metric names; with metricName, its label keys; with metricName and labelKey, that label's values.",
    requires: capabilities => capabilities.observability?.discovery.metrics === true,
  },
  queryParamSchema: wrapSchemaForQueryParams(getMetricLabelKeysArgsSchema),
  responseSchema: getMetricLabelKeysResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = getMetricLabelKeysArgsSchema.parse(pickParams(getMetricLabelKeysArgsSchema, params));
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getMetricLabelKeys(args), { keys: [] });
  },
});

export const GET_METRIC_LABEL_VALUES = createNewRoute(NEW_ROUTE_DEFS.GET_METRIC_LABEL_VALUES, {
  reader: true,
  mcp: {
    toolset: 'observability_analytics',
    name: 'list_metric_names',
    description:
      "List metric names; with metricName, its label keys; with metricName and labelKey, that label's values.",
    requires: capabilities => capabilities.observability?.discovery.metrics === true,
  },
  queryParamSchema: wrapSchemaForQueryParams(getMetricLabelValuesArgsSchema),
  responseSchema: getMetricLabelValuesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = getMetricLabelValuesArgsSchema.parse(pickParams(getMetricLabelValuesArgsSchema, params));
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getMetricLabelValues(args), { values: [] });
  },
});

export const GET_ENTITY_TYPES = createNewRoute(NEW_ROUTE_DEFS.GET_ENTITY_TYPES, {
  reader: true,
  // Only the observability MCP App calls it (as an app-only tool), for its filter bars' suggestions.
  mcp: {
    toolset: 'observability',
    name: 'list_observability_values',
    description: 'Values seen in observability data (entity types and names, service names, environments, tags).',
    requires: capabilities => capabilities.observability !== null,
  },
  responseSchema: getEntityTypesResponseSchema,
  handler: async ({ mastra }) => {
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getEntityTypes({}), { entityTypes: [] });
  },
});

export const GET_ENTITY_NAMES = createNewRoute(NEW_ROUTE_DEFS.GET_ENTITY_NAMES, {
  reader: true,
  // Only the observability MCP App calls it (as an app-only tool), for its filter bars' suggestions.
  mcp: {
    toolset: 'observability',
    name: 'list_observability_values',
    description: 'Values seen in observability data (entity types and names, service names, environments, tags).',
    requires: capabilities => capabilities.observability !== null,
  },
  queryParamSchema: wrapSchemaForQueryParams(getEntityNamesArgsSchema.partial()),
  responseSchema: getEntityNamesResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = getEntityNamesArgsSchema.parse(pickParams(getEntityNamesArgsSchema, params));
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getEntityNames(args), { names: [] });
  },
});

export const GET_SERVICE_NAMES = createNewRoute(NEW_ROUTE_DEFS.GET_SERVICE_NAMES, {
  reader: true,
  // Only the observability MCP App calls it (as an app-only tool), for its filter bars' suggestions.
  mcp: {
    toolset: 'observability',
    name: 'list_observability_values',
    description: 'Values seen in observability data (entity types and names, service names, environments, tags).',
    requires: capabilities => capabilities.observability !== null,
  },
  responseSchema: getServiceNamesResponseSchema,
  handler: async ({ mastra }) => {
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getServiceNames({}), { serviceNames: [] });
  },
});

export const GET_ENVIRONMENTS = createNewRoute(NEW_ROUTE_DEFS.GET_ENVIRONMENTS, {
  reader: true,
  // Only the observability MCP App calls it (as an app-only tool), for its filter bars' suggestions.
  mcp: {
    toolset: 'observability',
    name: 'list_observability_values',
    description: 'Values seen in observability data (entity types and names, service names, environments, tags).',
    requires: capabilities => capabilities.observability !== null,
  },
  responseSchema: getEnvironmentsResponseSchema,
  handler: async ({ mastra }) => {
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getEnvironments({}), { environments: [] });
  },
});

export const GET_TAGS = createNewRoute(NEW_ROUTE_DEFS.GET_TAGS, {
  reader: true,
  // Only the observability MCP App calls it (as an app-only tool), for its filter bars' suggestions.
  mcp: {
    toolset: 'observability',
    name: 'list_observability_values',
    description: 'Values seen in observability data (entity types and names, service names, environments, tags).',
    requires: capabilities => capabilities.observability !== null,
  },
  queryParamSchema: wrapSchemaForQueryParams(getTagsArgsSchema.partial()),
  responseSchema: getTagsResponseSchema,
  handler: async ({ mastra, ...params }) => {
    const args = getTagsArgsSchema.parse(pickParams(getTagsArgsSchema, params));
    const observabilityStore = await getObservabilityStore(mastra);
    return await withDiscoveryFallback(() => observabilityStore.getTags(args), { tags: [] });
  },
});

// ============================================================================
// Capabilities Route
// ============================================================================

const getObservabilityCapabilitiesResponseSchema = z.object({
  observabilityStorageType: z
    .string()
    .nullable()
    .describe('Class name of the configured observability storage, or null when none is configured'),
  capabilities: observabilityStorageCapabilitiesSchema,
});

// Uses createRoute (not createNewRoute) so clients can ask what is supported
// even on an @mastra/core too old for the newer observability endpoints.
export const GET_CAPABILITIES = withObservabilityReader(
  createRoute({
    ...NEW_ROUTE_DEFS.GET_CAPABILITIES,
    // Only the observability explorer MCP App calls it (as an app-only tool), to learn which views the store supports.
    mcp: {
      toolset: 'observability',
      name: 'get_observability_capabilities',
      description: 'Which optional observability APIs the observability store supports.',
      requires: capabilities => capabilities.observability !== null,
    },
    responseType: 'json',
    responseSchema: getObservabilityCapabilitiesResponseSchema,
    tags: ['Observability'],
    requiresAuth: true,
    handler: async ({ mastra }) => {
      try {
        const observabilityStore = await mastra.getStorage()?.getStore('observability');
        if (!observabilityStore) {
          return { observabilityStorageType: null, capabilities: NO_OBSERVABILITY_STORAGE_CAPABILITIES };
        }
        return {
          observabilityStorageType: observabilityStore.constructor.name,
          capabilities: getObservabilityStorageCapabilities(observabilityStore),
        };
      } catch (error) {
        return handleError(error, "Error calling: 'get observability capabilities'");
      }
    },
  }),
);

export const NEW_ROUTES = {
  QUERY_TRACES,
  QUERY_THREADS,
  QUERY_SPANS,
  LIST_LOGS,
  LIST_SCORES,
  CREATE_SCORE,
  DELETE_SCORES,
  GET_SCORE,
  GET_SCORE_AGGREGATE,
  GET_SCORE_BREAKDOWN,
  GET_SCORE_TIME_SERIES,
  GET_SCORE_PERCENTILES,
  LIST_FEEDBACK,
  GET_FEEDBACK,
  CREATE_FEEDBACK,
  REPLACE_FEEDBACK,
  DELETE_FEEDBACK,
  UPDATE_FEEDBACK_REVIEW_STATUS,
  GET_FEEDBACK_AGGREGATE,
  GET_FEEDBACK_BREAKDOWN,
  GET_FEEDBACK_TIME_SERIES,
  GET_FEEDBACK_PERCENTILES,
  LIST_METRICS,
  GET_METRIC_AGGREGATE,
  GET_METRIC_BREAKDOWN,
  GET_METRIC_TIME_SERIES,
  GET_METRIC_PERCENTILES,
  GET_METRIC_NAMES,
  GET_METRIC_LABEL_KEYS,
  GET_METRIC_LABEL_VALUES,
  GET_ENTITY_TYPES,
  GET_ENTITY_NAMES,
  GET_SERVICE_NAMES,
  GET_ENVIRONMENTS,
  GET_TAGS,
  GET_CAPABILITIES,
};
