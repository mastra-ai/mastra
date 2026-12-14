import {
  listFeedbackResponseSchema,
  listLogsArgsSchema,
  listLogsResponseSchema,
  threadQueryResponseSchema,
  traceQueryRequestSchema,
  traceQueryResponseSchema,
} from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { MCPServer } from '@mastra/mcp';
import { z } from 'zod';
import { traceSpans } from './trace-server';

export const EXPLORER_URI = 'ui://mastra/observability-explorer';

const at = (seconds: number) => new Date(Date.now() - 60_000 + seconds * 1000).toISOString();

/** Root spans of two runs, one per agent, as the built-in server's trace tools return them. */
const traces = [
  {
    traceId: 'trace-1',
    threadId: 'thread-weather',
    entityName: 'weather-agent',
    input: 'what is the weather?',
    startedAt: at(0),
    endedAt: at(6),
  },
  {
    traceId: 'trace-2',
    threadId: 'thread-support',
    entityName: 'support-agent',
    input: 'refund order 42',
    startedAt: at(10),
    endedAt: at(12),
  },
];

/** One memory thread per run, as `query_threads` lists them. */
const threadRow = (trace: (typeof traces)[number]) => ({
  organizationId: null,
  threadId: trace.threadId,
  firstTraceId: trace.traceId,
  lastTraceId: trace.traceId,
  resourceId: null,
  userId: null,
  entityType: 'agent',
  entityId: trace.entityName,
  entityName: trace.entityName,
  entityVersionId: null,
  runId: null,
  sessionId: null,
  requestId: null,
  serviceName: null,
  experimentId: null,
  environment: null,
  executionSource: null,
  status: 'success' as const,
  startedAt: trace.startedAt,
  endedAt: trace.endedAt,
  timeToFirstChunkMs: null,
  inputPreview: trace.input,
  outputPreview: 'done',
  errorPreview: null,
  traceCount: 1,
});

/** The support run's error, as the store previews it in a list row and records it on the root span. */
export const FAILED_TRACE_ERROR = {
  preview: 'Carrier lookup failed',
  name: 'CarrierError',
  message: 'Carrier lookup failed for order 42: the carrier API answered 503.',
};

const queryRow = (trace: (typeof traces)[number]) => ({
  traceId: trace.traceId,
  rootSpanId: 'root',
  name: `agent run: '${trace.entityName}'`,
  entityId: trace.entityName,
  parentSpanId: null,
  createdAt: trace.startedAt,
  metadata: null,
  inputPreview: trace.input,
  outputPreview: 'done',
  errorPreview: null,
  threadId: null,
  resourceId: null,
  startedAt: trace.startedAt,
  endedAt: trace.endedAt,
  entityName: trace.entityName,
  entityType: 'agent',
  environment: null,
  status: 'success' as const,
});

const listRow = (trace: (typeof traces)[number]) => ({
  ...traceSpans[0]!,
  traceId: trace.traceId,
  name: `agent run: '${trace.entityName}'`,
  entityType: 'agent',
  entityId: trace.entityName,
  entityName: trace.entityName,
  input: trace.input,
  startedAt: trace.startedAt,
  endedAt: trace.endedAt,
  createdAt: trace.startedAt,
  updatedAt: trace.endedAt,
});

/** One log line per run: the support agent's carrier lookup failed. */
const logRecords = [
  { level: 'info' as const, message: 'Forecast fetched for Lisbon', traceId: 'trace-1', entityName: 'weather-agent' },
  {
    level: 'error' as const,
    message: 'Carrier lookup failed for order 42',
    traceId: 'trace-2',
    entityName: 'support-agent',
  },
].map((log, index) => ({ ...log, timestamp: new Date(at(index * 10 + 2)), spanId: 'root', entityType: 'agent' }));

/** Applies the one predicate shape these tests open the list with: `entityName` equals a literal. */
function matches(where: unknown, trace: (typeof traces)[number]): boolean {
  if (!where) return true;
  const predicate = where as { op: string; args?: unknown[]; left?: { path?: string }; right?: { literal?: unknown } };
  if (predicate.op === 'and') return predicate.args!.every(arg => matches(arg, trace));
  if (predicate.op === 'eq' && predicate.left?.path === 'entityName')
    return trace.entityName === predicate.right?.literal;
  if (predicate.op === 'eq' && predicate.left?.path === 'threadId') return trace.threadId === predicate.right?.literal;
  throw new Error(`Unsupported predicate in test server: ${JSON.stringify(where)}`);
}

/**
 * What `get_observability_capabilities` reports for a store that runs trace queries (the shape DuckDB reports),
 * less the aggregates, discovery and span/thread queries this server doesn't serve; or for one that only lists.
 */
function capabilities(traceQuery: boolean, logs: boolean, threads = false, feedback = false) {
  const queries = {
    traceQuery,
    traceQueryTextSearch: false,
    traceQueryRootDuration: traceQuery,
    traceQueryContextIds: traceQuery,
    traceQueryContextFields: traceQuery,
    traceQueryTimeToFirstChunk: traceQuery,
    traceQueryRootSpanFields: traceQuery,
    traceQueryRootEntityId: traceQuery,
    traceQueryTimeToFirstChunkSort: traceQuery,
    traceQueryTimeToFirstToken: traceQuery,
    traceQueryTimeToFirstTokenSort: traceQuery,
    traceQueryOutcomeFields: traceQuery,
    traceQueryTenantScope: traceQuery,
  };
  return {
    metrics: false,
    logs,
    discovery: {
      entityTypes: false,
      entityNames: false,
      serviceNames: false,
      environments: false,
      tags: false,
      metrics: false,
    },
    deltaPolling: false,
    ...queries,
    traceQueryDiscovery: false,
    traceAggregate: false,
    threadQuery: threads,
    threadQueryRows: threads,
    spanQuery: false,
    spanQueryTextSearch: false,
    spanQueryContextFields: false,
    spanQueryModelFields: false,
    spanQueryOutcomeFields: false,
    spanAggregate: false,
    spanAggregateModelDimensions: false,
    aggregateTimeToFirstMeasures: false,
    feedback,
  };
}

/**
 * The observability tools the observability explorer calls, answering as the built-in server does for a store that runs
 * trace queries (`traceQuery`) or one that only lists traces. Requests are validated as the real tools validate
 * them: `query_traces` with core's request schema, `list_traces` with integer paging. With `logs`, the store
 * also keeps logs and the caller can read them through `list_logs`, filtered by `level`.
 */
function capabilitiesTool(traceQuery: boolean, logs: boolean, threads: boolean, feedback: boolean) {
  return createTool({
    id: 'get_observability_capabilities',
    description: 'Store capabilities',
    inputSchema: z.object({}),
    execute: async () => ({
      observabilityStorageType: 'Test',
      capabilities: capabilities(traceQuery, logs, threads, feedback),
      tools: { logs, metrics: false },
    }),
  });
}

function failingCapabilitiesTool() {
  return createTool({
    id: 'get_observability_capabilities',
    description: 'Store capabilities',
    inputSchema: z.object({}),
    execute: async () => {
      throw new Error('This store does not report its capabilities.');
    },
  });
}

export function observabilityExplorerServer({
  traceQuery,
  logs = false,
  threads = false,
  withCapabilities = true,
  tracePages,
  failedTrace = false,
  feedback = false,
  traceHeld,
}: {
  traceQuery: boolean;
  /**
   * `query_traces` lists one trace per page; a later page fails while `failLaterPages` returns true.
   * Omitted: every matching trace on one page.
   */
  tracePages?: { failLaterPages: () => boolean };
  logs?: boolean;
  /** The store also runs thread queries: `query_threads` lists one thread per run, and `get_span` reads a span. */
  threads?: boolean;
  /** `false` plays a server that can't report its store's capabilities: the tool fails. */
  withCapabilities?: boolean;
  /** The support run failed: its row previews the error, and `get_span` reads the full error on its root span. */
  failedTrace?: boolean;
  /** The store keeps feedback: `list_feedback` answers one comment per trace. */
  feedback?: boolean;
  /** Holds `get_trace` until it settles. */
  traceHeld?: Promise<void>;
}) {
  const calls: { tool: string; args: Record<string, any> }[] = [];
  const record = (tool: string, args: Record<string, any>) => calls.push({ tool, args });

  const queryTools = {
    query_traces: createTool({
      id: 'query_traces',
      description: 'Queries traces',
      inputSchema: z.object({}).passthrough(),
      execute: async args => {
        record('query_traces', args);
        const request = traceQueryRequestSchema.parse(args);
        const rows = traces
          .filter(trace => matches(request.where, trace))
          .map(queryRow)
          .map(row =>
            failedTrace && row.traceId === 'trace-2'
              ? { ...row, status: 'error' as const, outputPreview: null, errorPreview: FAILED_TRACE_ERROR.preview }
              : row,
          );
        if (!tracePages) return traceQueryResponseSchema.parse({ traces: rows, page: { next: null } });
        const index = Number(request.page?.after ?? 0);
        if (index > 0 && tracePages.failLaterPages()) throw new Error('Storage timed out');
        const next = index + 1 < rows.length ? String(index + 1) : null;
        return traceQueryResponseSchema.parse({ traces: rows.slice(index, index + 1), page: { next } });
      },
    }),
  };
  const listTools = {
    list_traces: createTool({
      id: 'list_traces',
      description: 'Lists traces',
      inputSchema: z.object({ page: z.number().int().optional(), perPage: z.number().int().optional() }).passthrough(),
      execute: async args => {
        record('list_traces', args);
        return {
          pagination: { total: traces.length, page: args.page ?? 0, perPage: args.perPage ?? 25, hasMore: false },
          spans: traces.map(listRow),
        };
      },
    }),
  };

  const logTools = {
    list_logs: createTool({
      id: 'list_logs',
      description: 'Lists logs',
      inputSchema: z.object({}).passthrough(),
      execute: async args => {
        record('list_logs', args);
        const { filters } = listLogsArgsSchema.parse({ filters: { level: args.level } });
        const rows = logRecords.filter(log => !filters?.level || [filters.level].flat().includes(log.level));
        return listLogsResponseSchema.parse({
          logs: rows,
          pagination: { total: rows.length, page: 0, perPage: 25, hasMore: false },
        });
      },
    }),
  };

  const threadTools = {
    query_threads: createTool({
      id: 'query_threads',
      description: 'Queries threads',
      inputSchema: z.object({}).passthrough(),
      outputSchema: threadQueryResponseSchema,
      execute: async args => {
        record('query_threads', args);
        return { threads: traces.map(threadRow), page: { next: null } };
      },
    }),
  };

  /** A span read in full: the model asked for the weather tool, whose span carries the call's id and result. */
  const fullSpan = (traceId: string, spanId: string) => {
    const span = traceSpans.find(candidate => candidate.spanId === spanId);
    if (!span) throw new Error(`Span ${spanId} not found`);
    const full = { ...span, traceId, input: { city: 'Lisbon' }, output: { forecast: 'Sunny' } };
    if (failedTrace && traceId === 'trace-2' && spanId === 'root') {
      return { ...full, output: null, error: { name: FAILED_TRACE_ERROR.name, message: FAILED_TRACE_ERROR.message } };
    }
    if (spanId === 'llm') {
      return {
        ...full,
        output: { text: '', toolCalls: [{ toolCallId: 'call-1', toolName: 'get-weather', args: { city: 'Lisbon' } }] },
      };
    }
    if (spanId === 'tool') return { ...full, attributes: { toolCallId: 'call-1' } };
    return full;
  };
  const spanTools = {
    get_span: createTool({
      id: 'get_span',
      description: 'Reads a span',
      inputSchema: z.object({ traceId: z.string(), spanId: z.string() }),
      execute: async args => {
        record('get_span', args);
        return { span: fullSpan(args.traceId, args.spanId) };
      },
    }),
  };

  const feedbackTools = {
    list_feedback: createTool({
      id: 'list_feedback',
      description: 'Lists feedback',
      inputSchema: z.object({}).passthrough(),
      execute: async args => {
        record('list_feedback', args);
        const traceId = typeof args.traceId === 'string' ? args.traceId : 'trace-1';
        return listFeedbackResponseSchema.parse({
          feedback: [
            {
              feedbackId: `feedback-${traceId}`,
              timestamp: new Date(at(8)),
              traceId,
              feedbackType: 'comment',
              value: `Forecast checked on ${traceId}`,
              reviewStatus: 'needs-review',
            },
          ],
          pagination: { total: 1, page: 0, perPage: 10, hasMore: false },
        });
      },
    }),
  };

  const server = new MCPServer({
    id: 'traces',
    name: 'Traces',
    version: '1.0.0',
    tools: {
      ...(traceQuery ? queryTools : listTools),
      ...(logs ? logTools : {}),
      ...(threads ? threadTools : {}),
      ...(threads || failedTrace ? spanTools : {}),
      ...(feedback ? feedbackTools : {}),
      get_observability_capabilities: withCapabilities
        ? capabilitiesTool(traceQuery, logs, threads, feedback)
        : failingCapabilitiesTool(),
      get_trace: createTool({
        id: 'get_trace',
        description: 'Reads a trace',
        inputSchema: z.object({ traceId: z.string(), offset: z.number().optional() }),
        execute: async args => {
          record('get_trace', args);
          await traceHeld;
          return { traceId: args.traceId, spanCount: traceSpans.length, spans: traceSpans };
        },
      }),
    },
  });
  return { server, calls };
}
