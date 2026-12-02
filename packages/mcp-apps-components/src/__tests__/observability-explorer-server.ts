import {
  listLogsArgsSchema,
  listLogsResponseSchema,
  threadQueryRequestSchema,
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
  { traceId: 'trace-1', entityName: 'weather-agent', input: 'what is the weather?', startedAt: at(0), endedAt: at(6) },
  { traceId: 'trace-2', entityName: 'support-agent', input: 'refund order 42', startedAt: at(10), endedAt: at(12) },
];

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

/** Two conversations, as `query_threads` returns them: each a thread of runs by one agent. */
const threadRows = [
  { threadId: 'thread-1', entityName: 'concierge-agent', startedAt: at(20), endedAt: at(40), traceCount: 3 },
  { threadId: 'thread-2', entityName: 'billing-agent', startedAt: at(25), endedAt: at(30), traceCount: 1 },
].map(thread => ({
  ...thread,
  organizationId: null,
  firstTraceId: `${thread.threadId}-trace-1`,
  lastTraceId: `${thread.threadId}-trace-${thread.traceCount}`,
  resourceId: null,
  userId: null,
  entityType: 'agent',
  entityId: thread.entityName,
  entityVersionId: null,
  runId: null,
  sessionId: null,
  requestId: null,
  serviceName: null,
  experimentId: null,
  environment: null,
  executionSource: null,
  status: 'success' as const,
  timeToFirstChunkMs: null,
  inputPreview: null,
  outputPreview: null,
  errorPreview: null,
}));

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
  throw new Error(`Unsupported predicate in test server: ${JSON.stringify(where)}`);
}

/**
 * What `get_observability_capabilities` reports for a store that runs trace queries (the shape DuckDB reports),
 * less the aggregates, discovery and span queries this server doesn't serve; or for one that only lists. With
 * `threads`, the store also lists thread rows.
 */
function capabilities(traceQuery: boolean, logs: boolean, threads: boolean) {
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
    feedback: false,
  };
}

/**
 * The observability tools the observability explorer calls, answering as the built-in server does for a store that runs
 * trace queries (`traceQuery`) or one that only lists traces. Requests are validated as the real tools validate
 * them: `query_traces` with core's request schema, `list_traces` with integer paging. With `logs`, the store
 * also keeps logs and the caller can read them through `list_logs`, filtered by `level`. With `threads`, it lists
 * thread rows through `query_threads`, validated with core's request schema, and names the values it has seen.
 */
function capabilitiesTool(traceQuery: boolean, logs: boolean, threads: boolean) {
  return createTool({
    id: 'get_observability_capabilities',
    description: 'Store capabilities',
    inputSchema: z.object({}),
    execute: async () => ({
      observabilityStorageType: 'Test',
      capabilities: capabilities(traceQuery, logs, threads),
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
}: {
  traceQuery: boolean;
  logs?: boolean;
  threads?: boolean;
  /** `false` plays a server that can't report its store's capabilities: the tool fails. */
  withCapabilities?: boolean;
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
        const rows = traces.filter(trace => matches(request.where, trace)).map(queryRow);
        return traceQueryResponseSchema.parse({ traces: rows, page: { next: null } });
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
      execute: async args => {
        record('query_threads', args);
        threadQueryRequestSchema.parse(args);
        return threadQueryResponseSchema.parse({ threads: threadRows, page: { next: null } });
      },
    }),
    list_observability_values: createTool({
      id: 'list_observability_values',
      description: 'Values seen in observability data',
      inputSchema: z.object({ kind: z.string() }).passthrough(),
      execute: async ({ kind }) => {
        if (kind === 'entityNames') return { names: threadRows.map(thread => thread.entityName) };
        if (kind === 'environments') return { environments: [] };
        throw new Error(`Unsupported kind in test server: ${kind}`);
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
      get_observability_capabilities: withCapabilities
        ? capabilitiesTool(traceQuery, logs, threads)
        : failingCapabilitiesTool(),
      get_trace: createTool({
        id: 'get_trace',
        description: 'Reads a trace',
        inputSchema: z.object({ traceId: z.string(), offset: z.number().optional() }),
        execute: async args => {
          record('get_trace', args);
          return { traceId: args.traceId, spanCount: traceSpans.length, spans: traceSpans };
        },
      }),
    },
  });
  return { server, calls };
}
