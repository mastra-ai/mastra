import type { Command as CommanderCommand } from 'commander';
import { getAnalytics } from '../../analytics/index.js';
import { requestApi } from './client.js';
import { ApiCliError, errorEnvelope, toApiCliError } from './errors.js';
import { FACTORY_API_ROUTE_CATALOG, FACTORY_API_ROUTE_METADATA } from './factory-route-metadata.generated.js';
import { isFeedbackScoreWrite, prepareFeedbackScoreInput, requestFeedbackScoreWrite } from './feedback-score-writes.js';
import { parseInput, resolvePathParams, stripPathParamsFromInput } from './input.js';
import { LEARNING_ROUTE_METADATA } from './learning-route-metadata.js';
import { normalizeData } from './normalizers.js';
import { normalizeSuccess, writeJson } from './output.js';
import { normalizeResponse } from './response-normalizer.js';
import { API_ROUTE_METADATA } from './route-metadata.generated.js';
import { buildCommandExamples, getCommandSchema } from './schema.js';
import { hostedObservabilityAuthHint, resolveTarget } from './target.js';
import type { ApiGlobalOptions, ResolvedTarget } from './target.js';
import type { ApiCommandActionOptions, ApiCommandDescriptor, HttpMethod } from './types.js';

const API_ANALYTICS_SHUTDOWN_TIMEOUT_MS = 1000;

/**
 * All route metadata addressable by CLI commands: generated `@mastra/server`
 * and Factory routes plus hand-authored Mastra platform learning routes.
 */
export const CLI_ROUTE_METADATA = {
  ...API_ROUTE_METADATA,
  ...FACTORY_API_ROUTE_METADATA,
  ...LEARNING_ROUTE_METADATA,
} as const;

export const API_COMMANDS = {} as Record<string, ApiCommandDescriptor>;

export function registerApiCommand(program: CommanderCommand): void {
  for (const key of Object.keys(API_COMMANDS)) {
    delete API_COMMANDS[key];
  }

  const api = program
    .command('api')
    .description('Call Mastra APIs')
    .option('--url <url>', 'target Mastra server URL')
    .option(
      '--server-api-prefix <serverApiPrefix>',
      'API route prefix of the Mastra server (default: /api; also honors MASTRA_API_PREFIX)',
    )
    .option('--header <header>', 'custom HTTP header (repeatable)', collect, [])
    .option('--timeout <ms>', 'client-side request timeout')
    .option('--pretty', 'pretty-print JSON output', false)
    .addHelpText(
      'after',
      `
Target:
  Without --url, runtime commands use a local mastra dev server at http://localhost:4111 when it is reachable.
  Observability commands (trace, span, log, score, metric, feedback) also use it, unless hosted configuration
  is present: a linked project (.mastra-project.json), MASTRA_PROJECT_ID, MASTRA_PLATFORM_ACCESS_TOKEN or
  MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT in the environment or .env, or an X-Mastra-Project-Id header.`,
    );

  const agent = api.command('agent').description('List, inspect, and run agents');
  addAction(agent, 'list', 'GET /agents', { description: 'List available agents', list: true });
  addAction(agent, 'get', 'GET /agents/:agentId', { description: 'Get agent details' });
  addAction(agent, 'run', 'POST /agents/:agentId/generate', {
    description: 'Run an agent with JSON input',
    input: 'required',
    examples: [
      {
        description: 'Run an agent with a text prompt',
        command: `mastra api agent run weather-agent '{"messages":"What is the weather in London?"}'`,
      },
      {
        description: 'Run an agent and persist messages to a thread',
        command: `mastra api agent run weather-agent '{"messages":"What is the weather in London?","memory":{"thread":"thread_abc123","resource":"user_123"}}'`,
      },
    ],
  });

  const workflow = api.command('workflow').description('List, inspect, and run workflows');
  addAction(workflow, 'list', 'GET /workflows', { description: 'List available workflows', list: true });
  addAction(workflow, 'get', 'GET /workflows/:workflowId', { description: 'Get workflow details' });
  const workflowRun = workflow.command('run').description('Manage workflow runs');
  addAction(workflowRun, 'start', 'POST /workflows/:workflowId/start-async', {
    description: 'Start a workflow run',
    input: 'required',
    defaultTimeoutMs: 120_000,
    examples: [
      {
        description: 'Start a workflow run',
        command: `mastra api workflow run start data-pipeline '{"inputData":{"source":"s3://bucket/data.csv"}}'`,
      },
    ],
  });
  addAction(workflowRun, 'list', 'GET /workflows/:workflowId/runs', {
    description: 'List workflow runs',
    input: 'optional',
    list: true,
  });
  addAction(workflowRun, 'get', 'GET /workflows/:workflowId/runs/:runId', {
    description: 'Get workflow run details',
  });
  addAction(workflowRun, 'resume', 'POST /workflows/:workflowId/resume-async', {
    description: 'Resume a suspended workflow run',
    input: 'required',
    positionals: ['workflowId', 'runId'],
    defaultTimeoutMs: 120_000,
    examples: [
      {
        description: 'Resume a suspended workflow run. The run must currently be suspended.',
        command: `mastra api workflow run resume data-pipeline run_123 '{"resumeData":{"approved":true}}'`,
      },
    ],
  });
  addAction(workflowRun, 'cancel', 'POST /workflows/:workflowId/runs/:runId/cancel', {
    description: 'Cancel a workflow run',
  });

  const tool = api.command('tool').description('List, inspect, and execute tools');
  addAction(tool, 'list', 'GET /tools', { description: 'List available tools', list: true });
  addAction(tool, 'get', 'GET /tools/:toolId', { description: 'Get tool details and input schema' });
  addAction(tool, 'execute', 'POST /tools/:toolId/execute', {
    description: 'Execute a tool with JSON input',
    input: 'required',
    examples: [
      {
        description: 'Execute a tool with raw tool input. The CLI sends this as the route data field.',
        command: `mastra api tool execute get-weather '{"location":"San Francisco"}'`,
      },
      {
        description: 'Execute a tool with an explicit data wrapper',
        command: `mastra api tool execute get-weather '{"data":{"location":"San Francisco"}}'`,
      },
    ],
  });

  const mcp = api.command('mcp').description('List and inspect MCP servers');
  addAction(mcp, 'list', 'GET /mcp/v0/servers', { description: 'List MCP servers', list: true });
  addAction(mcp, 'get', 'GET /mcp/v0/servers/:id', { description: 'Get MCP server details' });
  const mcpTool = mcp.command('tool').description('List, inspect, and execute MCP tools');
  addAction(mcpTool, 'list', 'GET /mcp/:serverId/tools', {
    description: 'List tools for an MCP server',
    input: 'optional',
    list: true,
  });
  addAction(mcpTool, 'get', 'GET /mcp/:serverId/tools/:toolId', {
    description: 'Get MCP tool details',
  });
  addAction(mcpTool, 'execute', 'POST /mcp/:serverId/tools/:toolId/execute', {
    description: 'Execute an MCP tool with JSON input',
    input: 'required',
    examples: [
      {
        description: 'Execute an MCP tool with raw tool input. The CLI sends this as the route data field.',
        command: `mastra api mcp tool execute my-server calculator '{"num1":2,"num2":3,"operation":"add"}'`,
      },
      {
        description: 'Execute an MCP tool with an explicit data wrapper',
        command: `mastra api mcp tool execute my-server calculator '{"data":{"num1":2,"num2":3,"operation":"add"}}'`,
      },
    ],
  });

  const thread = api.command('thread').description('Manage memory threads and messages');
  addAction(thread, 'list', 'GET /memory/threads', { description: 'List memory threads', list: true });
  addAction(thread, 'get', 'GET /memory/threads/:threadId', { description: 'Get thread details' });
  addAction(thread, 'create', 'POST /memory/threads', {
    description: 'Create a memory thread',
    input: 'required',
    examples: [
      {
        description: 'Create a memory thread',
        command: `mastra api thread create '{"agentId":"weather-agent","resourceId":"user_123","threadId":"thread_abc123","title":"Support conversation"}'`,
      },
    ],
  });
  addAction(thread, 'update', 'PATCH /memory/threads/:threadId', {
    description: 'Update a memory thread',
    input: 'required',
    examples: [
      {
        description: 'Update a memory thread',
        command: `mastra api thread update thread_abc123 '{"agentId":"weather-agent","title":"Updated title"}'`,
      },
    ],
  });
  addAction(thread, 'delete', 'DELETE /memory/threads/:threadId', {
    description: 'Delete a memory thread',
    input: 'required',
    examples: [
      {
        description: 'Delete a memory thread',
        command: `mastra api thread delete thread_abc123 '{"agentId":"weather-agent","resourceId":"user_123"}'`,
      },
    ],
  });
  addAction(thread, 'messages', 'GET /memory/threads/:threadId/messages', {
    description: 'List messages in a memory thread',
    input: 'optional',
    list: true,
  });

  const memory = api.command('memory').description('Search and manage agent memory');
  addAction(memory, 'search', 'GET /memory/search', {
    description: 'Search long-term memory',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'Search long-term memory',
        command: `mastra api memory search '{"agentId":"weather-agent","resourceId":"user_123","searchQuery":"caching strategy","limit":10}'`,
      },
    ],
  });
  const current = memory.command('current').description('Read and update working memory');
  addAction(current, 'get', 'GET /memory/threads/:threadId/working-memory', {
    description: 'Get current working memory',
    input: 'required',
    pathParamsFromInput: ['threadId'],
    examples: [
      {
        description: 'Read current working memory',
        command: `mastra api memory current get '{"threadId":"thread_abc123","agentId":"code-reviewer"}'`,
      },
    ],
  });
  addAction(current, 'update', 'POST /memory/threads/:threadId/working-memory', {
    description: 'Update current working memory',
    input: 'required',
    pathParamsFromInput: ['threadId'],
    examples: [
      {
        description: 'Update current working memory. Requires working memory to be enabled for the memory instance.',
        command: `mastra api memory current update '{"threadId":"thread_abc123","agentId":"code-reviewer","workingMemory":"Remember the user prefers concise responses."}'`,
      },
    ],
  });
  addAction(memory, 'status', 'GET /memory/status', {
    description: 'Get memory system status',
    input: 'required',
    examples: [
      {
        description: 'Get memory status for an agent',
        command: `mastra api memory status '{"agentId":"weather-agent"}'`,
      },
      {
        description: 'Get memory status for an agent, resource, and thread',
        command: `mastra api memory status '{"agentId":"weather-agent","resourceId":"user_123","threadId":"thread_abc123"}'`,
      },
    ],
  });

  const trace = api.command('trace').description('Inspect observability traces');
  addAction(trace, 'list', 'GET /observability/traces/light', {
    description: 'List observability traces',
    list: true,
    verboseRouteKey: 'GET /observability/traces',
    examples: [
      { description: 'List lightweight traces', command: `mastra api trace list '{"page":0,"perPage":20}'` },
      { description: 'List full traces', command: `mastra api trace list '{"page":0,"perPage":20}' --verbose` },
    ],
  });
  addAction(trace, 'get', 'GET /observability/traces/:traceId/light', {
    description: 'Get trace details',
    verboseRouteKey: 'GET /observability/traces/:traceId',
    examples: [
      { description: 'Get lightweight trace details', command: 'mastra api trace get trace_123' },
      { description: 'Get full trace details', command: 'mastra api trace get trace_123 --verbose' },
    ],
  });
  addAction(trace, 'span', 'GET /observability/traces/:traceId/spans/:spanId', {
    description: 'Get a trace span',
    examples: [{ description: 'Get a specific trace span', command: 'mastra api trace span trace_123 span_456' }],
  });
  addAction(trace, 'query', 'POST /observability/traces/query', {
    description: 'Query observability traces with advanced predicates',
    input: 'required',
    examples: [
      {
        description: 'Query traces in a time range',
        command: `mastra api trace query '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"}}'`,
      },
      {
        description: 'Query traces containing failed tool calls',
        command: `mastra api trace query '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"spans":{"some":{"op":"and","args":[{"op":"eq","left":{"path":"spanType"},"right":{"literal":"tool_call"}},{"op":"exists","path":"error"}]}}}}'`,
      },
      {
        description: 'Find traces with a span whose content contains every word (Mastra Platform only)',
        note: 'Word search (hasAllTokens) works only on Mastra Platform; self-hosted servers reject it.',
        command: `mastra api trace query '{"timeRange":{"from":"2026-08-07T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"spans":{"some":{"op":"hasAllTokens","left":{"path":"all"},"right":{"literal":"refund order"}}}}}'`,
      },
    ],
  });
  addAction(trace, 'aggregate', 'POST /observability/traces/aggregate', {
    description: 'Aggregate observability traces into grouped measures',
    input: 'required',
    examples: [
      {
        description: 'Count traces and error rate per entity over 7 days',
        command: `mastra api trace aggregate '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"groupBy":["entityName"],"measures":["count","errorRate"]}'`,
      },
      {
        description: 'Top 10 entities by cost, with total tokens',
        command: `mastra api trace aggregate '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"groupBy":["entityName"],"measures":["tokens.total.sum","cost.sum"],"orderBy":{"field":"cost.sum","direction":"desc"},"limit":10}'`,
      },
      {
        description: 'Daily trace count and p95 duration for one agent',
        command: `mastra api trace aggregate '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"eq","left":{"path":"entityName"},"right":{"literal":"weather-agent"}},"interval":"1d","measures":["count","duration.p95"]}'`,
      },
    ],
  });

  const span = api.command('span').description('Query and aggregate observability spans');
  addAction(span, 'query', 'POST /observability/spans/query', {
    description: 'Query observability spans with advanced predicates',
    input: 'required',
    examples: [
      {
        description: 'Query failed tool calls in the last day',
        command: `mastra api span query '{"timeRange":{"from":"2026-08-07T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"and","args":[{"op":"eq","left":{"path":"spanType"},"right":{"literal":"tool_call"}},{"op":"eq","left":{"path":"status"},"right":{"literal":"error"}}]}}'`,
      },
      {
        description: 'Query runs of one agent, including runs nested under other agents or workflows',
        command: `mastra api span query '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"and","args":[{"op":"eq","left":{"path":"spanType"},"right":{"literal":"agent_run"}},{"op":"eq","left":{"path":"entityName"},"right":{"literal":"weather-agent"}}]},"page":{"limit":50}}'`,
      },
      {
        description: 'Fetch the next page by passing data.page.next as page.after',
        command: `mastra api span query '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"and","args":[{"op":"eq","left":{"path":"spanType"},"right":{"literal":"agent_run"}},{"op":"eq","left":{"path":"entityName"},"right":{"literal":"weather-agent"}}]},"page":{"limit":50,"after":"NEXT_CURSOR"}}'`,
      },
      {
        description: 'Find spans whose error contains every word (Mastra Platform only)',
        note: 'Word search (hasAllTokens) works only on Mastra Platform; self-hosted servers reject it.',
        command: `mastra api span query '{"timeRange":{"from":"2026-08-07T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"hasAllTokens","left":{"path":"error"},"right":{"literal":"connection refused"}}}'`,
      },
    ],
  });
  addAction(span, 'aggregate', 'POST /observability/spans/aggregate', {
    description: 'Aggregate observability spans into grouped measures',
    input: 'required',
    examples: [
      {
        description: 'Daily agent runs by status',
        command: `mastra api span aggregate '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"eq","left":{"path":"spanType"},"right":{"literal":"agent_run"}},"groupBy":["status"],"interval":"1d","measures":["count"]}'`,
      },
      {
        description: 'Tools with the highest error rate, with call count and p95 duration',
        command: `mastra api span aggregate '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"eq","left":{"path":"spanType"},"right":{"literal":"tool_call"}},"groupBy":["entityName"],"measures":["count","errorRate","duration.p95"],"orderBy":{"field":"errorRate","direction":"desc"},"limit":10}'`,
      },
      {
        description: 'Model tokens and cost per root entity',
        command: `mastra api span aggregate '{"timeRange":{"from":"2026-08-01T00:00:00.000Z","to":"2026-08-08T00:00:00.000Z"},"where":{"op":"eq","left":{"path":"spanType"},"right":{"literal":"model_generation"}},"groupBy":["rootEntityName"],"measures":["tokens.total.sum","cost.sum"]}'`,
      },
    ],
  });

  const log = api.command('log').description('Inspect runtime logs');
  addAction(log, 'list', 'GET /observability/logs', {
    description: 'List runtime logs',
    input: 'optional',
    list: true,
    examples: [
      { description: 'List recent logs', command: 'mastra api log list' },
      {
        description: 'List info logs with pagination',
        command: `mastra api log list '{"level":"info","page":0,"perPage":50}'`,
      },
    ],
  });

  const metric = api.command('metric').description('Query observability metrics');
  addAction(metric, 'aggregate', 'POST /observability/metrics/aggregate', {
    description: 'Get an aggregate metric value',
    input: 'required',
    examples: [
      {
        description: 'Get an average latency metric',
        command: `mastra api metric aggregate '{"name":"latency_ms","aggregation":"avg"}'`,
      },
    ],
  });
  addAction(metric, 'breakdown', 'POST /observability/metrics/breakdown', {
    description: 'Get metric values grouped by a label or field',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'Break down latency by model',
        command: `mastra api metric breakdown '{"name":"latency_ms","aggregation":"avg","groupBy":"model","limit":10}'`,
      },
    ],
  });
  addAction(metric, 'timeseries', 'POST /observability/metrics/timeseries', {
    description: 'Get metric values over time',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'Get hourly average latency',
        command: `mastra api metric timeseries '{"name":"latency_ms","aggregation":"avg","interval":"1h"}'`,
      },
    ],
  });
  addAction(metric, 'percentiles', 'POST /observability/metrics/percentiles', {
    description: 'Get metric percentile values over time',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'Get latency percentiles',
        command: `mastra api metric percentiles '{"name":"latency_ms","percentiles":[0.5,0.95,0.99],"interval":"1h"}'`,
      },
    ],
  });
  addAction(metric, 'names', 'GET /observability/discovery/metric-names', {
    description: 'List discovered metric names',
    input: 'optional',
    list: true,
    examples: [
      { description: 'Search metric names', command: `mastra api metric names '{"prefix":"lat","limit":10}'` },
    ],
  });
  addAction(metric, 'label-keys', 'GET /observability/discovery/metric-label-keys', {
    description: 'List label keys for a metric',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'List label keys for a metric',
        command: `mastra api metric label-keys '{"metricName":"latency_ms"}'`,
      },
    ],
  });
  addAction(metric, 'label-values', 'GET /observability/discovery/metric-label-values', {
    description: 'List label values for a metric label key',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'Search label values for a metric label key',
        command: `mastra api metric label-values '{"metricName":"latency_ms","labelKey":"model","prefix":"g","limit":10}'`,
      },
    ],
  });

  const score = api.command('score').description('Create, list, and inspect scores');
  addAction(score, 'create', 'POST /observability/scores', {
    description: 'Create a score',
    input: 'required',
    examples: [
      {
        description: 'Create an observability score',
        command: `mastra api score create '{"score":{"traceId":"trace_123","scorerId":"quality","score":0.95}}'`,
      },
    ],
  });
  addAction(score, 'list', 'GET /observability/scores', {
    description: 'List scores',
    input: 'optional',
    list: true,
    examples: [
      {
        description: 'List observability scores with pagination',
        command: `mastra api score list '{"page":0,"perPage":50}'`,
      },
      {
        description: 'List observability scores for a run',
        command: `mastra api score list '{"runId":"run_123","page":0,"perPage":50}'`,
      },
    ],
  });
  addAction(score, 'get', 'GET /observability/scores/:scoreId', {
    description: 'Get score details',
    examples: [{ description: 'Get an observability score by ID', command: 'mastra api score get score_123' }],
  });
  addAction(score, 'delete', 'DELETE /observability/scores', {
    description: 'Delete scores by ID',
    input: 'required',
    examples: [
      {
        description: 'Delete scores for an organization and resource',
        command: `mastra api score delete '{"scoreIds":["score_123"],"organizationId":"org_123","resourceId":"resource_123"}'`,
      },
    ],
  });

  const feedback = api.command('feedback').description('Create, inspect, replace, review, and delete feedback');
  addAction(feedback, 'create', 'POST /observability/feedback', {
    description: 'Create feedback on a trace or span',
    input: 'required',
    examples: [
      {
        description: 'Add textual feedback to a stored trace',
        command: `mastra api feedback create '{"contextMode":"resolve","feedback":{"traceId":"trace_123","feedbackType":"comment","feedbackSource":"user","value":"actionable","feedbackUserId":"reviewer_123"}}'`,
      },
    ],
  });
  addAction(feedback, 'list', 'GET /observability/feedback', {
    description: 'List feedback with filters and pagination',
    list: true,
    examples: [
      {
        description: 'List feedback for a trace',
        command: `mastra api feedback list '{"traceId":"trace_123","page":0,"perPage":50}'`,
      },
    ],
  });
  addAction(feedback, 'get', 'GET /observability/feedback/:feedbackId', {
    description: 'Get feedback by ID, or null when missing',
    examples: [{ description: 'Get feedback by ID', command: 'mastra api feedback get feedback_123' }],
  });
  addAction(feedback, 'replace', 'PUT /observability/feedback/:feedbackId', {
    description: 'Replace the full feedback record, retaining its original ID, trace ID, and timestamp',
    input: 'required',
    examples: [
      {
        description: 'Replace feedback using its original identity and timestamp',
        command: `mastra api feedback replace feedback_123 '{"feedback":{"feedbackId":"feedback_123","traceId":"trace_123","timestamp":"2026-11-11T10:00:00.123Z","feedbackType":"comment","feedbackSource":"user","value":"corrected"}}'`,
      },
    ],
  });
  addAction(feedback, 'review-status', 'PATCH /observability/feedback/:feedbackId/review-status', {
    description: 'Set feedback review status to needs-review or reviewed',
    input: 'required',
    examples: [
      {
        description: 'Mark existing feedback as reviewed',
        command: `mastra api feedback review-status feedback_123 '{"reviewStatus":"reviewed"}'`,
      },
    ],
  });
  addAction(feedback, 'delete', 'DELETE /observability/feedback', {
    description: 'Delete feedback by ID',
    input: 'required',
    examples: [
      {
        description: 'Delete feedback for an organization',
        command: `mastra api feedback delete '{"feedbackIds":["feedback_123"],"organizationId":"org_123"}'`,
      },
    ],
  });

  for (const [group, kind, selector] of [
    [score, 'scores', { scorerId: 'quality' }],
    [feedback, 'feedback', { feedbackType: 'rating' }],
  ] as const) {
    for (const [operation, description, args] of [
      ['aggregate', 'Aggregate numeric values', { aggregation: 'avg' }],
      ['breakdown', 'Group numeric values by dimension', { aggregation: 'avg', groupBy: ['entityName'] }],
      ['timeseries', 'Bucket numeric values over time', { aggregation: 'avg', interval: '1d' }],
      ['percentiles', 'Calculate numeric percentiles over time', { percentiles: [0.5, 0.95], interval: '1d' }],
    ] as const) {
      addAction(group, operation, `POST /observability/${kind}/${operation}`, {
        description,
        input: 'required',
        examples: [
          {
            description,
            command: `mastra api ${group.name()} ${operation} '${JSON.stringify({ ...selector, ...args })}'`,
          },
        ],
      });
    }
  }

  const dataset = api.command('dataset').description('Create, list, and inspect datasets');
  addAction(dataset, 'list', 'GET /datasets', { description: 'List datasets', list: true });
  addAction(dataset, 'get', 'GET /datasets/:datasetId', { description: 'Get dataset details' });
  addAction(dataset, 'create', 'POST /datasets', {
    description: 'Create a dataset',
    input: 'required',
    examples: [{ description: 'Create a dataset', command: `mastra api dataset create '{"name":"weather-eval"}'` }],
  });
  addAction(dataset, 'items', 'GET /datasets/:datasetId/items', {
    description: 'List dataset items',
    input: 'optional',
    list: true,
  });

  const experiment = api.command('experiment').description('Run and inspect dataset experiments');
  addAction(experiment, 'list', 'GET /datasets/:datasetId/experiments', {
    description: 'List dataset experiments',
    input: 'optional',
    list: true,
  });
  addAction(experiment, 'get', 'GET /datasets/:datasetId/experiments/:experimentId', {
    description: 'Get experiment details',
  });
  addAction(experiment, 'run', 'POST /datasets/:datasetId/experiments', {
    description: 'Run a dataset experiment',
    input: 'required',
    examples: [
      {
        description: 'Run a dataset experiment',
        command: `mastra api experiment run dataset_123 '{"name":"baseline"}'`,
      },
    ],
  });
  addAction(experiment, 'results', 'GET /datasets/:datasetId/experiments/:experimentId/results', {
    description: 'List experiment results',
    input: 'optional',
    list: true,
  });

  const factory = api.command('factory').description('Manage Factory projects and automation');
  const factoryProject = factory.command('project').description('Manage Factory projects');
  addAction(factoryProject, 'list', FACTORY_API_ROUTE_CATALOG.projectList, {
    description: 'List Factory projects for the current organization',
    list: true,
    routePlacement: 'origin',
  });
  addAction(factoryProject, 'get', FACTORY_API_ROUTE_CATALOG.projectGet, {
    description: 'Get a Factory project',
    routePlacement: 'origin',
  });
  addAction(factoryProject, 'create', FACTORY_API_ROUTE_CATALOG.projectCreate, {
    description: 'Create a Factory project',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryProject, 'update', FACTORY_API_ROUTE_CATALOG.projectUpdate, {
    description: 'Update a Factory project',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryProject, 'delete', FACTORY_API_ROUTE_CATALOG.projectDelete, {
    description: 'Delete a Factory project',
    routePlacement: 'origin',
  });
  const factoryEnvironment = factoryProject
    .command('environment')
    .description('Manage a Factory project sandbox environment');
  addAction(factoryEnvironment, 'get', FACTORY_API_ROUTE_CATALOG.projectEnvironmentGet, {
    description: 'Get the sandbox environment of a Factory project: provider settings and its repositories in order',
    routePlacement: 'origin',
  });
  addAction(factoryEnvironment, 'update', FACTORY_API_ROUTE_CATALOG.projectEnvironmentUpdate, {
    description: 'Update the sandbox environment of a Factory project: provider settings, repository order and setup',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description:
          'Set a provider setting; the settings object is merged onto the stored document and null removes a key',
        command: `mastra api factory project environment update <project-id> '{"settings":{"cpuCount":2}}'`,
      },
      {
        description: 'Set the command that runs once in the workspace root after every repository is set up',
        command: `mastra api factory project environment update <project-id> '{"workspaceSetupCommand":"pnpm -r build"}'`,
      },
      {
        description: 'Build the environment every night at 03:00 UTC and on pushes to the default branch',
        command: `mastra api factory project environment update <project-id> '{"buildTriggers":{"schedule":{"enabled":true,"cron":"0 3 * * *","timezone":"UTC"},"push":{"enabled":true}}}'`,
      },
    ],
  });
  addAction(factoryEnvironment, 'build', FACTORY_API_ROUTE_CATALOG.projectEnvironmentBuild, {
    description: 'Build the sandbox environment template of a Factory project now',
    routePlacement: 'origin',
  });
  const factoryEnvironmentBuilds = factoryEnvironment
    .command('builds')
    .description('Inspect the environment template builds of a Factory project');
  addAction(factoryEnvironmentBuilds, 'list', FACTORY_API_ROUTE_CATALOG.projectEnvironmentBuilds, {
    description:
      'List the environment template builds of a Factory project, newest first, when the provider keeps history',
    routePlacement: 'origin',
  });
  addAction(factoryEnvironmentBuilds, 'get', FACTORY_API_ROUTE_CATALOG.projectEnvironmentBuildGet, {
    description: 'Get the live status of one environment template build of a Factory project',
    routePlacement: 'origin',
    examples: [
      {
        description: 'A composite build id (E2B uses <templateId>:<buildId>) is passed as is; the CLI encodes it',
        command: `mastra api factory project environment builds get <project-id> 'tpl_123:bld_456'`,
      },
    ],
  });
  const factoryEnvironmentVariables = factoryEnvironment
    .command('variables')
    .description('Manage the sandbox environment variables of a Factory project; values are never returned');
  addAction(factoryEnvironmentVariables, 'list', FACTORY_API_ROUTE_CATALOG.projectSandboxEnvsList, {
    description: 'List the sandbox environment variables of a Factory project: names and where they apply',
    routePlacement: 'origin',
  });
  addAction(factoryEnvironmentVariables, 'set', FACTORY_API_ROUTE_CATALOG.projectSandboxEnvSet, {
    description: 'Add a sandbox environment variable or replace its value; it applies to build, runtime or both',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Give every command in the sandbox a token',
        command: `mastra api factory project environment variables set <project-id> NPM_TOKEN '{"value":"<token>","appliesTo":"runtime"}'`,
      },
    ],
  });
  addAction(factoryEnvironmentVariables, 'update', FACTORY_API_ROUTE_CATALOG.projectSandboxEnvUpdate, {
    description: 'Change where a sandbox environment variable applies without changing its value',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryEnvironmentVariables, 'delete', FACTORY_API_ROUTE_CATALOG.projectSandboxEnvDelete, {
    description: 'Delete a sandbox environment variable',
    routePlacement: 'origin',
  });

  const factoryWorkItem = factory.command('work-item').description('Manage Factory work items');
  addAction(factoryWorkItem, 'list', FACTORY_API_ROUTE_CATALOG.workItemList, {
    description: 'List Factory work items and running sessions',
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Find work items nobody has started by title, key, number or source id',
        command: `mastra api factory work-item list <project-id> '{"started":"false","q":"login flow","limit":10}'`,
      },
    ],
  });
  addAction(factoryWorkItem, 'starters', FACTORY_API_ROUTE_CATALOG.workItemStarters, {
    description: 'Count the cards behind each new-session starter',
    routePlacement: 'origin',
  });
  addAction(factoryWorkItem, 'activity', FACTORY_API_ROUTE_CATALOG.workItemActivity, {
    description: 'List when Factory work items were created and completed since an instant',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Activity since the start of June',
        command: `mastra api factory work-item activity <project-id> '{"since":"2026-06-01T00:00:00.000Z"}'`,
      },
    ],
  });
  addAction(factoryWorkItem, 'filter-options', FACTORY_API_ROUTE_CATALOG.workItemFilterOptions, {
    description: 'List the labels and people a Factory board can be filtered by',
    routePlacement: 'origin',
  });
  addAction(factoryWorkItem, 'create', FACTORY_API_ROUTE_CATALOG.workItemCreate, {
    description: 'Create a Factory work item in Intake',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Create a work item in Intake',
        command: `mastra api factory work-item create <project-id> '{"title":"Investigate flaky tests"}'`,
      },
    ],
  });
  addAction(factoryWorkItem, 'update', FACTORY_API_ROUTE_CATALOG.workItemUpdate, {
    description: 'Update Factory work-item metadata without changing its stage',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryWorkItem, 'delete', FACTORY_API_ROUTE_CATALOG.workItemDelete, {
    description: 'Delete a Factory work item',
    routePlacement: 'origin',
  });
  addAction(factoryWorkItem, 'transition', FACTORY_API_ROUTE_CATALOG.workItemTransition, {
    description: 'Transition a Factory work item using its expected revision',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Move a work item with optimistic concurrency',
        command: `mastra api factory work-item transition <project-id> <work-item-id> '{"board":"work","stage":"planning","requestId":"00000000-0000-4000-8000-000000000000","cause":"manual","expectedRevision":1}'`,
      },
    ],
  });
  addAction(factoryWorkItem, 'run-state', FACTORY_API_ROUTE_CATALOG.workItemRunState, {
    description: "Show what a card's board run records it doing, and why it needs attention when it does",
    routePlacement: 'origin',
  });
  addAction(factoryWorkItem, 'session-repository', FACTORY_API_ROUTE_CATALOG.workItemSessionRepository, {
    description: "Show which repository a card's session starts in, or why none can",
    routePlacement: 'origin',
  });
  addAction(factoryWorkItem, 'working-pull-request', FACTORY_API_ROUTE_CATALOG.workItemWorkingPullRequest, {
    description: "Make one of a card's linked pull requests the one its sessions work on",
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Work on pull request 42',
        command: `mastra api factory work-item working-pull-request <project-id> <work-item-id> '{"pullRequest":42,"expectedRevision":3}'`,
      },
    ],
  });
  addAction(factoryWorkItem, 'start', FACTORY_API_ROUTE_CATALOG.workItemStart, {
    description: 'Explicitly start a Factory work-item run',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryWorkItem, 'automation-run', FACTORY_API_ROUTE_CATALOG.workItemAutomationRun, {
    description: 'Enqueue an idempotent deferred skill dispatch for a trusted external orchestrator',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Dispatch a skill run with optimistic concurrency and an idempotent request id',
        command: `mastra api factory work-item automation-run <project-id> <work-item-id> '{"requestId":"00000000-0000-4000-8000-000000000000","expectedRevision":1,"role":"work","skillName":"factory-plan"}'`,
      },
    ],
  });

  const factorySession = factory.command('session').description("Inspect and manage a Factory project's sessions");
  addAction(factorySession, 'rows', FACTORY_API_ROUTE_CATALOG.sessionRows, {
    description: "List the sidebar's session rows of a view, grouped and in order, with how many match",
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: 'My sessions grouped by board, listing 25 rows of the Work board',
        command: `mastra api factory session rows <project-id> '{"owner":"mine","groupBy":"board","window":["board:work:25"]}'`,
      },
    ],
  });
  addAction(factorySession, 'activity', FACTORY_API_ROUTE_CATALOG.sessionActivity, {
    description: "List which of a project's sessions are running, waiting on a person or coming up",
    routePlacement: 'origin',
  });
  addAction(factorySession, 'list', FACTORY_API_ROUTE_CATALOG.sessionList, {
    description: "List a project's sessions you can see, with the cards each one follows",
    routePlacement: 'origin',
  });
  addAction(factorySession, 'get', FACTORY_API_ROUTE_CATALOG.sessionGet, {
    description: 'Show a session you can see and what you may do with it',
    routePlacement: 'origin',
  });
  addAction(factorySession, 'rename', FACTORY_API_ROUTE_CATALOG.sessionTitleUpdate, {
    description: 'Rename a session you own',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Rename a session',
        command: `mastra api factory session rename <session-id> '{"title":"Fix the login redirect"}'`,
      },
    ],
  });
  addAction(factorySession, 'generate-title', FACTORY_API_ROUTE_CATALOG.sessionTitleGenerate, {
    description: 'Have a model name a session you own from its conversation',
    routePlacement: 'origin',
  });
  addAction(factorySession, 'visibility', FACTORY_API_ROUTE_CATALOG.sessionVisibilityUpdate, {
    description: 'Share a session you own with the Factory, or make it yours alone',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Make a session private',
        command: `mastra api factory session visibility <session-id> '{"visibility":"private"}'`,
      },
    ],
  });
  addAction(factorySession, 'delete', FACTORY_API_ROUTE_CATALOG.sessionDelete, {
    description: 'Delete a session you own and its sandbox. Its stored conversation is kept',
    routePlacement: 'origin',
  });
  addAction(factorySession, 'sandbox-start', FACTORY_API_ROUTE_CATALOG.sessionSandboxStart, {
    description: "Start a session's sandbox without sending it a message",
    routePlacement: 'origin',
  });
  addAction(factorySession, 'sandbox-restart', FACTORY_API_ROUTE_CATALOG.sessionSandboxRestart, {
    description: "Reboot a session's sandbox, keeping its files; stops any run first",
    routePlacement: 'origin',
  });
  addAction(factorySession, 'sandbox-recreate', FACTORY_API_ROUTE_CATALOG.sessionSandboxRecreate, {
    description: "Replace a session's sandbox with a fresh one, losing its files; stops any run first",
    routePlacement: 'origin',
  });
  addAction(factorySession, 'answer-approval', FACTORY_API_ROUTE_CATALOG.sessionApprovalAnswer, {
    description: 'Approve or decline the tool call a session waits on',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Decline with a reason the session sees',
        command: `mastra api factory session answer-approval <session-id> '{"decision":"decline","reason":"Not on main"}'`,
      },
    ],
  });

  addAction(factory, 'boards', FACTORY_API_ROUTE_CATALOG.boardCatalog, {
    description: 'List the boards installed on a Factory project with their phases and transitions',
    routePlacement: 'origin',
  });

  const factoryBoard = factory
    .command('board')
    .description("Manage a Factory project's boards; the built-in Work board and app boards are edited per project");
  addAction(factoryBoard, 'get', FACTORY_API_ROUTE_CATALOG.boardGet, {
    description: "Get a board's definition and, except for the legacy Review board, its revision",
    routePlacement: 'origin',
  });
  addAction(factoryBoard, 'phases', FACTORY_API_ROUTE_CATALOG.boardPhases, {
    description: 'List the first cards under each phase of a Factory board, with how many each phase holds',
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: 'The ten latest bugs under each phase of the Work board, with the card bodies',
        command: `mastra api factory board phases <project-id> work '{"label":["bug"],"limit":10,"cards":"true"}'`,
      },
    ],
  });
  addAction(factoryBoard, 'create', FACTORY_API_ROUTE_CATALOG.boardCreate, {
    description: 'Create a board on a Factory project',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Create a board with a resting, a working and a terminal phase',
        command: `mastra api factory board create <project-id> '{"key":"bugs","name":"Bugs","phases":[{"key":"reported","name":"Reported","kind":"resting"},{"key":"fixing","name":"Fixing","kind":"working","runner":{"context":"work"}},{"key":"fixed","name":"Fixed","kind":"terminal"}]}'`,
      },
    ],
  });
  addAction(factoryBoard, 'update', FACTORY_API_ROUTE_CATALOG.boardReplace, {
    description:
      "Replace a board's definition, including the project's Work and app boards, using its expected revision",
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryBoard, 'delete', FACTORY_API_ROUTE_CATALOG.boardDelete, {
    description: 'Delete a board that has no cards (not the Work board), using its expected revision',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Delete a board at revision 2',
        command: `mastra api factory board delete <project-id> bugs '{"expectedRevision":2}'`,
      },
    ],
  });
  addAction(factoryBoard, 'reset', FACTORY_API_ROUTE_CATALOG.boardReset, {
    description:
      "Rewrite a project's Work or app board to Factory's current definition at the next revision, using its expected revision",
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Reset the Work board at revision 3',
        command: `mastra api factory board reset <project-id> work '{"expectedRevision":3}'`,
      },
    ],
  });

  addAction(factory, 'skills', FACTORY_API_ROUTE_CATALOG.skillList, {
    description: "List Factory skills; pass a projectId to include that project's edits",
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: "List skills with a project's edits",
        command: `mastra api factory skills '{"projectId":"<project-id>"}'`,
      },
    ],
  });

  addAction(factory, 'tools', FACTORY_API_ROUTE_CATALOG.toolCatalog, {
    description: 'List the tools Factory sessions get, with the ids board phases use to grant them',
    routePlacement: 'origin',
  });

  const factorySkill = factory
    .command('skill')
    .description("Create and edit a Factory project's skills; organization admins only");
  addAction(factorySkill, 'create', FACTORY_API_ROUTE_CATALOG.skillCreate, {
    description: 'Create a skill for one Factory project; the frontmatter name must match the skill name',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Create a release-notes skill for one project',
        command: `mastra api factory skill create <project-id> '{"name":"release-notes","content":"---\\nname: release-notes\\ndescription: Write release notes for a merged change\\n---\\n\\n# Release notes\\n"}'`,
      },
    ],
  });
  addAction(factorySkill, 'update', FACTORY_API_ROUTE_CATALOG.skillOverrideSave, {
    description:
      'Save a SKILL.md for one Factory project: an edit of an app skill, or a skill the project created; the frontmatter name must match the skill name',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Edit the factory-plan skill for one project',
        command: `mastra api factory skill update <project-id> factory-plan '{"content":"---\\nname: factory-plan\\ndescription: Our planning rules\\n---\\n\\n# Plan\\n"}'`,
      },
    ],
  });
  addAction(factorySkill, 'revert', FACTORY_API_ROUTE_CATALOG.skillOverrideRevert, {
    description:
      "Revert a Factory project's edit so the skill uses its original SKILL.md, or delete a skill the project created",
    routePlacement: 'origin',
  });

  addAction(factory, 'models', FACTORY_API_ROUTE_CATALOG.modelList, {
    description: "List the models you can run; pass a factoryId to list what a Factory project's sessions can run",
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: "List the models a Factory project's sessions can run",
        command: `mastra api factory models '{"factoryId":"<project-id>"}'`,
      },
    ],
  });

  addAction(factory, 'providers', FACTORY_API_ROUTE_CATALOG.providerList, {
    description: 'List model providers and which credential each one runs on for you',
    routePlacement: 'origin',
  });

  const factoryMemory = factory
    .command('memory')
    .description(
      "Read or change memory settings: yours, or the Factory's shared ones when factoryId names the project (admins only to change)",
    );
  addAction(factoryMemory, 'get', FACTORY_API_ROUTE_CATALOG.memorySettingsGet, {
    description: "Show your memory settings, or the Factory's with a factoryId",
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: "Show the Factory's shared memory settings",
        command: `mastra api factory memory get '{"factoryId":"<project-id>"}'`,
      },
    ],
  });
  addAction(factoryMemory, 'model', FACTORY_API_ROUTE_CATALOG.memoryModelUpdate, {
    description: "Set the observer or reflector model, or 'auto' to follow the session's model",
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Let your observer follow the session model',
        command: `mastra api factory memory model observer '{"modelId":"auto"}'`,
      },
    ],
  });
  addAction(factoryMemory, 'thresholds', FACTORY_API_ROUTE_CATALOG.memoryThresholdsUpdate, {
    description: 'Set how many tokens of conversation memory observes and reflects after',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Observe after 30,000 tokens',
        command: `mastra api factory memory thresholds '{"observationThreshold":30000}'`,
      },
    ],
  });
  addAction(factoryMemory, 'attachments', FACTORY_API_ROUTE_CATALOG.memoryAttachmentsUpdate, {
    description: "Set whether memory reads files and images: 'auto', true or false",
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Stop memory from reading attachments',
        command: `mastra api factory memory attachments '{"value":false}'`,
      },
    ],
  });

  const factoryDefaultModel = factory
    .command('default-model')
    .description('Read or set your own default model and model packs, which your new sessions start on');
  addAction(factoryDefaultModel, 'get', FACTORY_API_ROUTE_CATALOG.defaultModelGet, {
    description: 'Show your default model and your model packs',
    routePlacement: 'origin',
  });
  addAction(factoryDefaultModel, 'update', FACTORY_API_ROUTE_CATALOG.defaultModelUpdate, {
    description: 'Set the model your own new sessions start on',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Start your new sessions on one model',
        command: `mastra api factory default-model update '{"modelId":"openai/gpt-6.2-sol"}'`,
      },
    ],
  });

  const factoryModelPacks = factory
    .command('model-packs')
    .description('Manage your own model packs: models a session falls back through, in order');
  addAction(factoryModelPacks, 'update', FACTORY_API_ROUTE_CATALOG.modelPacksUpdate, {
    description: 'Replace your model packs and pick which one your new sessions start on',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Keep one pack and start new sessions on it',
        command: `mastra api factory model-packs update '{"modelPacks":[{"id":"quick","name":"Quick","models":[{"modelId":"openai/gpt-6-luna","thinkingLevel":"low"}]}],"defaultModelPackId":"quick"}'`,
      },
    ],
  });

  const factoryIntakeRoute = factory
    .command('intake-route')
    .description("Manage a Factory project's intake routes: where new cards land and which wait for a person");
  addAction(factoryIntakeRoute, 'list', FACTORY_API_ROUTE_CATALOG.intakeRouteList, {
    description: "List a project's intake routes in order, or one board's with boardKey",
    input: 'optional',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeRoute, 'get', FACTORY_API_ROUTE_CATALOG.intakeRouteGet, {
    description: 'Get an intake route',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeRoute, 'create', FACTORY_API_ROUTE_CATALOG.intakeRouteCreate, {
    description: "Add an intake route at the end of a project's routes",
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Send issues from trusted authors straight to Triage',
        command: `mastra api factory intake-route create <project-id> '{"name":"Trusted to Triage","when":{"operator":"AND","conditions":[{"field":"author.trusted","operator":"equals","value":true}]},"target":{"boardKey":"work","phaseKey":"triage"}}'`,
      },
    ],
  });
  addAction(factoryIntakeRoute, 'update', FACTORY_API_ROUTE_CATALOG.intakeRouteUpdate, {
    description: 'Change fields of an intake route using its expected revision',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeRoute, 'delete', FACTORY_API_ROUTE_CATALOG.intakeRouteDelete, {
    description: 'Delete an intake route using its expected revision',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeRoute, 'reorder', FACTORY_API_ROUTE_CATALOG.intakeRouteReorder, {
    description: 'Set the order of every intake route of a project',
    input: 'required',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeRoute, 'reroute-preview', FACTORY_API_ROUTE_CATALOG.intakeRouteReroutePreview, {
    description: "List untouched cards the project's intake routes would now file on a different board",
    routePlacement: 'origin',
  });
  addAction(factoryIntakeRoute, 'reroute', FACTORY_API_ROUTE_CATALOG.intakeRouteRerouteApply, {
    description: 'Move untouched cards to the board the intake routes now file them on',
    routePlacement: 'origin',
    defaultTimeoutMs: 120_000,
  });
  const factoryIntakeOrder = factory
    .command('intake-order')
    .description("Read or set the order in which a Factory project's boards are asked to take a new item");
  addAction(factoryIntakeOrder, 'get', FACTORY_API_ROUTE_CATALOG.intakeOrderGet, {
    description: 'Get the intake order, and whether it was saved or worked out from the order of the rules',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeOrder, 'set', FACTORY_API_ROUTE_CATALOG.intakeOrderUpdate, {
    description: 'Set the intake order, naming every board once',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Ask the docs board before Work',
        command: `mastra api factory intake-order set <project-id> '{"boardKeys":["docs","work"]}'`,
      },
    ],
  });
  const factoryNotRouted = factory
    .command('not-routed')
    .description("List and route again the items no board's intake rules took");
  addAction(factoryNotRouted, 'list', FACTORY_API_ROUTE_CATALOG.intakeNotRoutedList, {
    description: 'List items no board took, oldest first; pass nextCursor back as cursor for more',
    input: 'optional',
    routePlacement: 'origin',
  });
  addAction(factoryNotRouted, 'route-again', FACTORY_API_ROUTE_CATALOG.intakeRouteAgain, {
    description: 'Run intake again for an item no board took, filing it where the rules now say',
    routePlacement: 'origin',
  });
  const factoryIntake = factory
    .command('intake')
    .description(
      'Set up intake: which sources sync and which Factory project each feeds (admins only to change), check the rules against real items, or re-read the sources now',
    );
  addAction(factoryIntake, 'sources', FACTORY_API_ROUTE_CATALOG.intakeSourceList, {
    description: 'List the sources each connected service offers, by the id intake config and bindings take',
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: 'List Linear teams and projects',
        command: `mastra api factory intake sources '{"integrationId":"linear"}'`,
      },
    ],
  });
  addAction(factoryIntake, 'items', FACTORY_API_ROUTE_CATALOG.intakeItemList, {
    description: 'List the issues in the synced sources, a page at a time',
    input: 'optional',
    routePlacement: 'origin',
  });
  const factoryIntakeConfig = factory
    .command('intake-config')
    .description('Read or change which sources each service syncs');
  addAction(factoryIntakeConfig, 'get', FACTORY_API_ROUTE_CATALOG.intakeConfigGet, {
    description: 'Show which sources each service syncs',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeConfig, 'set', FACTORY_API_ROUTE_CATALOG.intakeConfigUpdate, {
    description: 'Choose the sources a service syncs; services you leave out keep theirs',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Sync one Linear team',
        command: `mastra api factory intake-config set '{"linear":{"enabled":true,"sourceIds":["<team-id>"]}}'`,
      },
    ],
  });
  const factoryIntakeBinding = factory
    .command('intake-binding')
    .description('Read or change which Factory project each synced source feeds');
  addAction(factoryIntakeBinding, 'list', FACTORY_API_ROUTE_CATALOG.intakeBindingList, {
    description: 'List which Factory project each source feeds',
    routePlacement: 'origin',
  });
  addAction(factoryIntakeBinding, 'set', FACTORY_API_ROUTE_CATALOG.intakeBindingSet, {
    description:
      'Make a source feed a Factory project, or stop it with factoryProjectId null (for Jira and Mastra Alerts, use intake-binding delete)',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Feed a Linear team into a Factory',
        command: `mastra api factory intake-binding set '{"integrationId":"linear","sourceId":"<team-id>","factoryProjectId":"<project-id>"}'`,
      },
    ],
  });
  addAction(factoryIntakeBinding, 'delete', FACTORY_API_ROUTE_CATALOG.intakeBindingDelete, {
    description: "Stop a source feeding one Factory project, keeping its other Factories' bindings",
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Stop a Jira project feeding one Factory',
        command: `mastra api factory intake-binding delete '{"integrationId":"jira","sourceId":"<jira-project-id>","factoryProjectId":"<project-id>"}'`,
      },
    ],
  });
  addAction(factoryIntake, 'dry-run', FACTORY_API_ROUTE_CATALOG.intakeDryRun, {
    description: 'Run the saved, or unsaved, intake rules and order over the newest 200 items',
    input: 'optional',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Preview asking the docs board before Work',
        command: `mastra api factory intake dry-run <project-id> '{"order":["docs","work"]}'`,
      },
    ],
  });
  addAction(factoryIntake, 'skipped', FACTORY_API_ROUTE_CATALOG.intakeSkippedList, {
    description:
      "How often each card-move rule was skipped in the last 30 days because its target couldn't take the card, with the newest skip",
    routePlacement: 'origin',
  });
  addAction(factoryIntake, 'test', FACTORY_API_ROUTE_CATALOG.intakeTest, {
    description: 'Show where intake would file one item, by URL or item id, and what every rule answered',
    input: 'required',
    routePlacement: 'origin',
    examples: [
      {
        description: 'Test an issue from a linked repository',
        command: `mastra api factory intake test <project-id> '{"url":"https://github.com/acme/app/issues/12"}'`,
      },
    ],
  });

  addAction(factoryIntake, 'refresh', FACTORY_API_ROUTE_CATALOG.intakeRefresh, {
    description: "Reconcile the project's intake sources now, filing anything an event missed",
    routePlacement: 'origin',
    defaultTimeoutMs: 120_000,
  });

  addAction(factory, 'metrics', FACTORY_API_ROUTE_CATALOG.metricsGet, {
    description: 'Get Factory project metrics',
    input: 'optional',
    routePlacement: 'origin',
  });

  const factoryHealth = factory.command('health').description('Inspect Factory queue health');
  addAction(factoryHealth, 'thresholds', FACTORY_API_ROUTE_CATALOG.healthThresholdsGet, {
    description: 'Get queue-health thresholds',
    routePlacement: 'origin',
  });

  const factoryDecision = factory.command('decision').description('Review Factory decisions');
  addAction(factoryDecision, 'list', FACTORY_API_ROUTE_CATALOG.decisionList, {
    description: 'List Factory decisions',
    input: 'optional',
    routePlacement: 'origin',
  });
  addAction(factoryDecision, 'queue', FACTORY_API_ROUTE_CATALOG.runQueue, {
    description: 'List automated runs waiting for a run slot and the runs holding one',
    routePlacement: 'origin',
  });
  addAction(factoryDecision, 'approve', FACTORY_API_ROUTE_CATALOG.decisionApprove, {
    description: 'Approve a Factory decision',
    routePlacement: 'origin',
  });
  addAction(factoryDecision, 'dismiss', FACTORY_API_ROUTE_CATALOG.decisionDismiss, {
    description: 'Dismiss a Factory decision',
    routePlacement: 'origin',
  });
  addAction(factoryDecision, 'retry', FACTORY_API_ROUTE_CATALOG.decisionRetry, {
    description: 'Retry a failed, retryable Factory decision',
    routePlacement: 'origin',
  });

  const factoryAttention = factory.command('attention').description('Manage the Factory attention inbox');
  addAction(factoryAttention, 'list', FACTORY_API_ROUTE_CATALOG.attentionList, {
    description: 'List the Factory attention inbox',
    input: 'optional',
    routePlacement: 'origin',
  });
  addAction(factoryAttention, 'read-all', FACTORY_API_ROUTE_CATALOG.attentionReadAll, {
    description: 'Mark Factory attention items as read',
    input: 'optional',
    routePlacement: 'origin',
  });
  addAction(factoryAttention, 'read', FACTORY_API_ROUTE_CATALOG.attentionRead, {
    description: 'Mark a Factory attention item as read',
    routePlacement: 'origin',
  });
  addAction(factoryAttention, 'archive', FACTORY_API_ROUTE_CATALOG.attentionArchive, {
    description: 'Archive a Factory attention item',
    routePlacement: 'origin',
  });
  addAction(factoryAttention, 'restore', FACTORY_API_ROUTE_CATALOG.attentionRestore, {
    description: 'Restore a Factory attention item',
    routePlacement: 'origin',
  });

  const learning = api
    .command('learning')
    .description('Query Trace Intelligence themes across agent traces (Mastra platform)');
  addAction(learning, 'entities', 'GET /learning/entities', {
    description: 'List entities with Trace Intelligence output',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'List agents with available trace signal themes',
        command: `mastra api learning entities '{"entityType":"agent"}'`,
      },
    ],
  });
  addAction(learning, 'snapshots', 'GET /learning/entities/:entityId/theme-snapshots', {
    description: 'List analysis snapshots for an entity and ordered trace signals',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'List snapshots for an agent across all four trace signals',
        command: `mastra api learning snapshots my-agent '{"entityType":"agent","signalNames":"goal,outcome,behavior,sentiment"}'`,
      },
    ],
  });
  addAction(learning, 'flow', 'GET /learning/entities/:entityId/theme-flow', {
    description: 'Get the cross-signal theme flow for one snapshot',
    input: 'required',
    examples: [
      {
        description: 'Get the goal-to-outcome flow for a snapshot',
        command: `mastra api learning flow my-agent '{"entityType":"agent","signalNames":"goal,outcome","snapshotId":"snapshot_abc"}'`,
      },
    ],
  });
  addAction(learning, 'paths', 'GET /learning/entities/:entityId/theme-paths', {
    description: 'Get per-trace theme assignments for one snapshot',
    input: 'required',
    examples: [
      {
        description: 'Map traces to themes across goal and outcome',
        command: `mastra api learning paths my-agent '{"entityType":"agent","signalNames":"goal,outcome","snapshotId":"snapshot_abc","limit":100}'`,
      },
    ],
  });

  const learningTheme = learning.command('theme').description('List and inspect trace signal themes');
  addAction(learningTheme, 'list', 'GET /learning/entities/:entityId/themes', {
    description: 'List themes for one trace signal in one snapshot',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'List goal themes in a snapshot',
        command: `mastra api learning theme list my-agent '{"entityType":"agent","signalName":"goal","snapshotId":"snapshot_abc"}'`,
      },
    ],
  });
  addAction(learningTheme, 'get', 'GET /learning/entities/:entityId/themes/:themeId', {
    description: 'Get one theme in one snapshot',
    input: 'required',
    examples: [
      {
        description: 'Get one goal theme in a snapshot',
        command: `mastra api learning theme get my-agent 42 '{"entityType":"agent","signalName":"goal","snapshotId":"snapshot_abc"}'`,
      },
    ],
  });
  addAction(learningTheme, 'examples', 'GET /learning/entities/:entityId/themes/:themeId/examples', {
    description: 'List trace examples for one theme in one snapshot',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'List trace examples for a theme',
        command: `mastra api learning theme examples my-agent 42 '{"entityType":"agent","signalName":"goal","snapshotId":"snapshot_abc","limit":10}'`,
      },
    ],
  });
  addAction(learningTheme, 'history', 'GET /learning/entities/:entityId/themes/:themeId/history', {
    description: 'Get lifecycle history for one durable theme',
    input: 'required',
    examples: [
      {
        description: 'Get history for a theme across snapshots',
        command: `mastra api learning theme history my-agent 42 '{"entityType":"agent","signalName":"goal"}'`,
      },
    ],
  });

  const learningNoise = learning.command('noise').description('Inspect unclustered (noise) traces');
  addAction(learningNoise, 'get', 'GET /learning/entities/:entityId/noise', {
    description: 'Get the noise bucket for one trace signal in one snapshot',
    input: 'required',
    examples: [
      {
        description: 'Get the goal noise bucket in a snapshot',
        command: `mastra api learning noise get my-agent '{"entityType":"agent","signalName":"goal","snapshotId":"snapshot_abc"}'`,
      },
    ],
  });
  addAction(learningNoise, 'examples', 'GET /learning/entities/:entityId/noise/examples', {
    description: 'List trace examples for the noise bucket in one snapshot',
    input: 'required',
    list: true,
    examples: [
      {
        description: 'List noise trace examples',
        command: `mastra api learning noise examples my-agent '{"entityType":"agent","signalName":"goal","snapshotId":"snapshot_abc","limit":10}'`,
      },
    ],
  });
}

/**
 * Registers one leaf API command and stores the descriptor used by execution and tests.
 *
 * The `name` string is intentionally the source of truth for the leaf command name. Required identity arguments are declared from route metadata (or `options.positionals` for query-backed IDs), and JSON input syntax is declared from `options.input`.
 *
 * @param parent - Commander group that owns the leaf command, such as `agent` or `workflow run`.
 * @param name - Leaf command name, without arguments. Example: `run`, `list`, or `execute`.
 * @param routeKey - Generated route metadata key in the form `METHOD /path/:param`.
 * @param options - Hand-authored CLI details that cannot be derived from the server route.
 */
function addAction(
  parent: CommanderCommand,
  name: string,
  routeKey: keyof typeof CLI_ROUTE_METADATA,
  options: ApiCommandActionOptions,
): void {
  const descriptor = buildDescriptor(parent, name, routeKey, options);
  // Keep the exported descriptor map aligned with the actual Commander tree.
  API_COMMANDS[descriptor.key] = descriptor;

  const command = parent.command(name).description(descriptor.description);
  for (const positional of descriptor.positionals) {
    // Keep identity args optional at Commander level so `--schema` can run without real IDs.
    // Actual requests still validate IDs before making an HTTP request.
    command.argument(
      `[${positional}]`,
      `${positional} (required for real requests; optional here to inspect the request schema without IDs)`,
    );
  }
  if (descriptor.acceptsInput) {
    // Keep JSON input optional at Commander level so `--schema` can run without sample input;
    // `parseInput` enforces required input for actual requests.
    command.argument('[input]');
  }
  const examples = buildCommandExamples(descriptor);

  if (examples.length > 0) {
    command.addHelpText(
      'after',
      `\nExamples:\n${examples
        .map(example => (example.note ? `  # ${example.note}\n  ${example.command}` : `  ${example.command}`))
        .join('\n')}`,
    );
  }

  if (descriptor.acceptsInput) {
    command.option('--schema', 'print request schema for this command');
  }
  if (descriptor.verbose) {
    command.option('--verbose', 'return the full response instead of the lightweight default');
  }

  command.action(async (...args: unknown[]) => {
    const command = args.at(-1) as CommanderCommand;
    // Commander passes all declared args before the command object; split identity IDs from JSON input.
    const { identityValues, maybeInput } = splitActionArgs(descriptor, args.slice(0, -1));
    const analytics = getAnalytics();
    const startedAt = process.hrtime();

    try {
      await executeDescriptor(descriptor, identityValues, maybeInput, command.optsWithGlobals() as ApiGlobalOptions);
      const [seconds, nanoseconds] = process.hrtime(startedAt);
      analytics?.trackCommand({
        command: `api-${descriptor.name}`,
        args: {
          positionalCount: identityValues.length,
          positionalPresent: identityValues.length > 0,
          hasInput: maybeInput !== undefined,
        },
        durationMs: seconds * 1000 + nanoseconds / 1_000_000,
        status: process.exitCode ? 'error' : 'success',
      });
    } finally {
      await shutdownApiAnalytics(analytics);
    }
  });
}

function splitActionArgs(
  descriptor: ApiCommandDescriptor,
  args: unknown[],
): { identityValues: string[]; maybeInput: string | undefined } {
  const values = args.filter(value => typeof value === 'string') as string[];
  const possibleInput = descriptor.acceptsInput ? values.at(-1) : undefined;

  if (possibleInput && looksLikeJsonObject(possibleInput) && values.length <= descriptor.positionals.length) {
    return { identityValues: values.slice(0, -1), maybeInput: possibleInput };
  }

  return {
    identityValues: values.slice(0, descriptor.positionals.length),
    maybeInput: descriptor.acceptsInput ? values[descriptor.positionals.length] : undefined,
  };
}

function looksLikeJsonObject(value: string): boolean {
  return value.trimStart().startsWith('{');
}

/**
 * Converts Commander wiring plus generated route metadata into a stable API command descriptor.
 *
 * Descriptors are the bridge between the user-facing CLI tree and generic runtime behavior: execution, schema output, response normalization, and regression tests all consume this shape.
 *
 * @param parent - Commander group that owns the leaf command.
 * @param name - Leaf command name as registered with Commander.
 * @param routeKey - Generated route metadata key used to pull method, path, params, and response shape.
 * @param options - CLI-only metadata, including description, input mode, examples, and overrides.
 */
function buildDescriptor(
  parent: CommanderCommand,
  name: string,
  routeKey: keyof typeof CLI_ROUTE_METADATA,
  options: ApiCommandActionOptions,
): ApiCommandDescriptor {
  const route = CLI_ROUTE_METADATA[routeKey];
  const verboseRoute = options.verboseRouteKey
    ? CLI_ROUTE_METADATA[options.verboseRouteKey as keyof typeof CLI_ROUTE_METADATA]
    : undefined;
  const commandName = [...commandPath(parent), parseCommandName(name)].join(' ');
  const pathParamsFromInput = new Set(options.pathParamsFromInput ?? []);
  // Most path params become positional CLI args; a few commands intentionally read IDs from JSON input.
  const positionals = options.positionals ?? route.pathParams.filter(param => !pathParamsFromInput.has(param));
  // List commands default to optional JSON so callers can pass pagination/filter objects.
  const inputMode = options.input ?? (options.list ? 'optional' : route.hasBody ? 'optional' : 'none');

  return {
    key: commandName.replace(/ ([a-z])/g, (_, letter: string) => letter.toUpperCase()),
    name: commandName,
    description: options.description,
    method: route.method as HttpMethod,
    path: route.path,
    positionals,
    acceptsInput: inputMode !== 'none',
    inputRequired: inputMode === 'required',
    list: options.list ?? false,
    responseShape: route.responseShape,
    queryParams: [...route.queryParams],
    bodyParams: [...route.bodyParams],
    routePlacement: options.routePlacement ?? 'api-prefix',
    defaultTimeoutMs: options.defaultTimeoutMs,
    examples: options.examples,
    verbose: verboseRoute
      ? {
          path: verboseRoute.path,
          responseShape: verboseRoute.responseShape,
          queryParams: [...verboseRoute.queryParams],
          bodyParams: [...verboseRoute.bodyParams],
        }
      : undefined,
  };
}

/**
 * Returns the nested command path below `api`, e.g. `workflow run` or `mcp tool`.
 *
 * @param command - Commander group whose ancestry should be converted into descriptor name segments.
 */
function commandPath(command: CommanderCommand): string[] {
  const names: string[] = [];
  let current: CommanderCommand | undefined = command;

  while (current && current.name() !== 'api') {
    // Walk upward then unshift so the descriptor name matches the visible CLI order.
    names.unshift(current.name());
    current = current.parent as CommanderCommand | undefined;
  }

  return names;
}

/**
 * Extracts the leaf command token from the string passed to `parent.command()`.
 *
 * @param name - Commander command declaration. Currently just the leaf token, but kept tolerant of future declarations like `run [input]`.
 */
function parseCommandName(name: string): string {
  return name.split(/\s+/)[0] ?? name;
}

/**
 * Flushes API command analytics without letting telemetry keep the CLI alive indefinitely.
 *
 * @param analytics - Lazily-created analytics client, if telemetry is enabled.
 */
function isUnauthorizedError(error: unknown): boolean {
  return error instanceof ApiCliError && error.code === 'HTTP_ERROR' && error.details.status === 401;
}

/**
 * True when the request hit an endpoint that the server doesn't know about.
 *
 * Used to detect cases like running a new CLI against an older `@mastra/server`
 * that hasn't shipped the lightweight route yet, so we can transparently fall
 * back to the verbose equivalent instead of failing the command outright.
 */
function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof ApiCliError &&
    error.code === 'HTTP_ERROR' &&
    (error.details.status === 404 || error.details.status === 405)
  );
}

async function shutdownApiAnalytics(analytics: ReturnType<typeof getAnalytics>): Promise<void> {
  if (!analytics) {
    return;
  }

  // Bound PostHog flush time; otherwise API commands can appear to hang after printing output.
  const exitTimer = setTimeout(() => {
    process.exit(process.exitCode ?? 0);
  }, API_ANALYTICS_SHUTDOWN_TIMEOUT_MS);

  try {
    await analytics.shutdown();
  } finally {
    clearTimeout(exitTimer);
  }
}

/**
 * Executes a descriptor-backed API command and writes a machine-readable JSON result.
 *
 * @param descriptor - Command metadata built from the Commander tree and generated route metadata.
 * @param positionalValues - Identity argument values captured from Commander, in descriptor order.
 * @param inputText - Optional inline JSON argument provided by the user.
 * @param options - Global `mastra api` flags such as target URL, headers, timeout, schema, and pretty output.
 */
export async function executeDescriptor(
  descriptor: ApiCommandDescriptor,
  positionalValues: string[],
  inputText: string | undefined,
  options: ApiGlobalOptions & { verbose?: boolean },
): Promise<void> {
  let target: ResolvedTarget | undefined;
  try {
    const requestDescriptor =
      options.verbose && descriptor.verbose ? { ...descriptor, ...descriptor.verbose } : descriptor;
    target = await resolveTarget(options, fetch, requestDescriptor.path);

    if (options.schema) {
      // Schema output is a discovery path, so it intentionally skips required argument validation.
      writeJson(await getCommandSchema(descriptor, target), options.pretty);
      return;
    }

    const input = parseInput(requestDescriptor, inputText);
    const pathParams = resolvePathParams(requestDescriptor, positionalValues, input);
    // Do not send IDs twice when a route path param was supplied through JSON input.
    const requestInput = prepareFeedbackScoreInput(
      requestDescriptor,
      stripPathParamsFromInput(input, pathParams),
      pathParams,
    );

    const requestOptions = {
      baseUrl: target.baseUrl,
      headers: target.headers,
      timeoutMs:
        requestDescriptor.defaultTimeoutMs && !options.timeout ? requestDescriptor.defaultTimeoutMs : target.timeoutMs,
      descriptor: requestDescriptor,
      pathParams,
      input: requestInput,
      apiPrefix: target.apiPrefix,
    };
    let response: unknown;
    let effectiveDescriptor = requestDescriptor;
    try {
      response = isFeedbackScoreWrite(requestDescriptor)
        ? await requestFeedbackScoreWrite(requestOptions, target.fallbackHeaders)
        : await requestApi(requestOptions);
    } catch (error) {
      if (!isFeedbackScoreWrite(requestDescriptor) && target.fallbackHeaders && isUnauthorizedError(error)) {
        response = await requestApi({ ...requestOptions, headers: target.fallbackHeaders });
      } else if (!options.verbose && descriptor.verbose && isNotFoundError(error)) {
        // The default route is unavailable on this server (e.g. a new CLI
        // talking to an older `@mastra/server` that hasn't shipped the
        // lightweight endpoint). Transparently retry against the verbose
        // route so the command still succeeds.
        const verboseDescriptor = { ...descriptor, ...descriptor.verbose };
        const verboseInput = parseInput(verboseDescriptor, inputText);
        const verbosePathParams = resolvePathParams(verboseDescriptor, positionalValues, verboseInput);
        const verboseRequestInput = stripPathParamsFromInput(verboseInput, verbosePathParams);
        response = await requestApi({
          ...requestOptions,
          descriptor: verboseDescriptor,
          pathParams: verbosePathParams,
          input: verboseRequestInput,
        });
        effectiveDescriptor = verboseDescriptor;
      } else {
        throw error;
      }
    }
    const normalized = normalizeData(effectiveDescriptor, normalizeResponse(response));
    const output = normalizeSuccess(normalized, effectiveDescriptor.list, effectiveDescriptor.responseShape);
    if (
      ['scoreList', 'feedbackList'].includes(effectiveDescriptor.key) &&
      normalized &&
      typeof normalized === 'object'
    ) {
      // Keep continuation cursors alongside the CLI's usual data/page envelope.
      for (const key of ['delta', 'deltaCursor'] as const) {
        if (key in normalized) Object.assign(output, { [key]: normalized[key as keyof typeof normalized] });
      }
    }
    writeJson(output, options.pretty);
  } catch (error) {
    const apiError = error instanceof ApiCliError ? error : toApiCliError(error);
    if (
      (descriptor.key.startsWith('feedback') || descriptor.key.startsWith('score')) &&
      apiError.code === 'HTTP_ERROR' &&
      (apiError.details.status === 405 || apiError.details.status === 501)
    ) {
      apiError.message = `Target server does not support ${descriptor.name}; check its version and enabled endpoints`;
    }
    const hint =
      target && apiError.code === 'HTTP_ERROR'
        ? hostedObservabilityAuthHint(target.baseUrl, apiError.details.status)
        : undefined;
    if (hint) {
      apiError.details.hint = hint;
    }
    writeJson(errorEnvelope(apiError), options.pretty, process.stderr);
    process.exitCode = 1;
  }
}

/** Commander option parser for repeatable flags. */
export function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}
