import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastraProject, PlatformAssistantSetupError, redactForModel } from '../index';
import type { WorkstationAssistantAction } from '../index';
import type { FailureEvidence } from './diagnosis';
import { errorText, findingFor } from './diagnosis';
import { REDACTED } from './redact';

const PROJECT_ID = 'proj_assist';
const TOKEN = 'assist-token';
const GATEWAY_KEY = 'gw-key-123';
const PREFIX = `/v1/server/projects/${PROJECT_ID}`;

/** One chat-completions request the gateway stand-in received, as the model would see it. */
interface GatewayCall {
  authorization: string | undefined;
  model: string;
  toolNames: string[];
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown }>;
}

/** What the scripted model does next: call one tool, or answer with text. */
type Turn = { toolCall: { name: string; arguments: Record<string, unknown> } } | { text: string };

/**
 * An OpenAI-compatible chat-completions endpoint standing in for the Mastra Gateway. Each request
 * is answered by the test's `script`, which sees the messages so far and returns the next turn as
 * a streamed response. Every request is recorded with its auth header, model and messages.
 */
async function startGateway() {
  const calls: GatewayCall[] = [];
  let script: (messages: GatewayCall['messages']) => Turn = () => ({ text: 'unscripted' });
  const app = new Hono();

  app.post('/v1/chat/completions', async c => {
    if (c.req.header('authorization') !== `Bearer ${GATEWAY_KEY}`) {
      return c.json({ error: { message: 'bad gateway key' } }, 401);
    }
    const body = (await c.req.json()) as {
      model: string;
      messages: GatewayCall['messages'];
      tools?: Array<{ function?: { name?: string } }>;
    };
    calls.push({
      authorization: c.req.header('authorization'),
      model: body.model,
      toolNames: (body.tools ?? []).map(tool => tool.function?.name ?? ''),
      messages: body.messages,
    });
    const turn = script(body.messages);
    const base = { id: `chatcmpl-${calls.length}`, object: 'chat.completion.chunk', created: 1, model: body.model };
    const chunks: unknown[] =
      'toolCall' in turn
        ? [
            {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_${calls.length}`,
                        type: 'function',
                        function: { name: turn.toolCall.name, arguments: JSON.stringify(turn.toolCall.arguments) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ]
        : [
            { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: turn.text }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ];
    const payload = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}`).join('\n\n')}\n\ndata: [DONE]\n\n`;
    return c.body(payload, 200, { 'content-type': 'text/event-stream' });
  });

  const server = await new Promise<ServerType>(resolve => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(started));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    setScript(next: typeof script) {
      script = next;
    },
    close: () => server.close(),
  };
}

type Row = Record<string, unknown>;

/** Secrets planted in span payloads, errors, logs and scores; none may reach the model. */
const PLANTED = [
  'sk-live-123',
  'tok-999',
  'sk-log-secret',
  'sk-huge-secret',
  'hunter2',
  'sk-cfg-secret',
  'sk-hdr-secret',
  'sk-preview-secret',
];
/** Spans and error-span count in the oversized trace. */
const HUGE_SPANS = 2000;
const HUGE_ERRORS = 500;
/** A chain of failed spans under the oversized trace's root, deeper than any path is followed. */
const DEEP_CHAIN = 300;
/** Failed Bulk runs and low Bulk scores: more than one page of either. */
const BULK_RUNS = 25;
const BULK_SCORES = 150;
const LONG = 'n'.repeat(5000);

const at = (second: number) => new Date(Date.UTC(2026, 11, 14, 9, 0, second)).toISOString();

function obsSpan(traceId: string, spanId: string, parentSpanId: string | null, fields: Row): Row {
  return {
    traceId,
    spanId,
    parentSpanId,
    spanType: 'tool_call',
    isEvent: false,
    error: null,
    entityType: null,
    entityId: null,
    entityName: 'Support',
    environment: null,
    input: null,
    output: null,
    attributes: null,
    metadata: null,
    ...fields,
  };
}

function nestedRun(): Row[] {
  const fields = (name: string, spanType: string, start: number, error: string | null) => ({
    name,
    spanType,
    entityType: 'agent',
    entityId: 'agent_nested',
    entityName: 'Nested',
    startedAt: at(50 + start),
    endedAt: at(51 + start),
    error: error ? { message: error } : null,
  });
  const failed = 'Model call failed: rate limited';
  return [
    obsSpan('trace-nested', 'nest-root', null, fields('agent run: Nested', 'agent_run', 0, failed)),
    obsSpan('trace-nested', 'nest-step', 'nest-root', fields('step: answer', 'workflow_step', 1, failed)),
    obsSpan('trace-nested', 'nest-search', 'nest-step', fields('tool: search', 'tool_call', 2, 'search returned 500')),
    obsSpan('trace-nested', 'nest-llm', 'nest-step', fields('llm: gpt-5-mini', 'model_generation', 3, failed)),
  ];
}

function wrappedRun(): Row[] {
  const fields = (name: string, spanType: string, start: number, error: string) => ({
    name,
    spanType,
    entityType: 'agent',
    entityId: 'agent_wrapped',
    entityName: 'Wrapped',
    startedAt: at(55 + start),
    endedAt: at(56 + start),
    error: { message: error },
  });
  return [
    obsSpan(
      'trace-wrapped',
      'wrap-root',
      null,
      fields('agent run: Wrapped', 'agent_run', 0, 'Error executing tool lookup: lookup timed out'),
    ),
    obsSpan('trace-wrapped', 'wrap-lookup', 'wrap-root', fields('tool: lookup', 'tool_call', 1, 'lookup timed out')),
    obsSpan('trace-wrapped', 'wrap-llm', 'wrap-root', fields('llm: gpt-5-mini', 'model_generation', 2, 'rate limited')),
  ];
}

/**
 * Two Support runs (one failing, one passing), a Support run that went on past a tool failure and
 * failed later, a Publisher run, a page and more of failing Bulk runs, and an oversized workflow trace,
 * with the logs and scores the Platform's query service would return for them.
 */
function observabilityRows() {
  const agentRoot = (traceId: string, error: unknown, start: number, end: number): Row =>
    obsSpan(traceId, `${traceId}-root`, null, {
      name: 'agent run: Support',
      spanType: 'agent_run',
      entityType: 'agent',
      entityId: 'agent_support',
      startedAt: at(start),
      endedAt: at(end),
      error,
    });
  const llm = (traceId: string, spanId: string, model: string, inputTokens: number, start: number): Row =>
    obsSpan(traceId, spanId, `${traceId}-root`, {
      name: `llm: ${model}`,
      spanType: 'model_generation',
      startedAt: at(start),
      endedAt: at(start + 1),
      attributes: { model, provider: 'openai', usage: { inputTokens, outputTokens: 50 } },
    });
  const spans: Row[] = [
    agentRoot('trace-fail', { message: 'Tool lookup-order failed' }, 10, 45),
    llm('trace-fail', 'fail-llm', 'gpt-5-nano', 9000, 11),
    obsSpan('trace-fail', 'fail-lookup', 'trace-fail-root', {
      name: 'tool: lookup-order',
      startedAt: at(12),
      endedAt: at(42),
      error: { message: 'Order service timed out after 30000ms', category: 'THIRD_PARTY' },
      input: { orderId: 'A-1001', apiKey: 'sk-live-123', callback: 'https://svc.example/hook?token=tok-999' },
    }),
    obsSpan('trace-fail', 'fail-customer', 'trace-fail-root', {
      name: 'tool: fetch-customer',
      startedAt: at(43),
      endedAt: at(44),
    }),
    agentRoot('trace-ok', null, 0, 6),
    llm('trace-ok', 'ok-llm', 'gpt-5-mini', 800, 1),
    obsSpan('trace-ok', 'ok-lookup', 'trace-ok-root', { name: 'tool: lookup-order', startedAt: at(2), endedAt: at(3) }),
    obsSpan('trace-ok', 'ok-customer', 'trace-ok-root', {
      name: 'tool: fetch-customer',
      startedAt: at(3),
      endedAt: at(4),
    }),
    obsSpan('trace-ok', 'ok-answer', 'trace-ok-root', {
      name: 'llm: gpt-5-mini answer',
      spanType: 'model_generation',
      startedAt: at(4),
      endedAt: at(5),
    }),
    obsSpan('trace-pub', 'trace-pub-root', null, {
      name: 'agent run: Publisher',
      spanType: 'agent_run',
      entityType: 'agent',
      entityId: 'agent_publisher',
      entityName: 'Publisher',
      startedAt: at(20),
      endedAt: at(21),
      error: { message: 'Release blocked' },
    }),
    // The tool failed and the agent went on; a later model call failed the run.
    {
      ...agentRoot('trace-recovered', { message: 'Model call failed: context length exceeded' }, 30, 40),
      // A preview cut short upstream; the error itself says more and is redacted by key.
      errorPreview: 'Model call failed: context len…',
    },
    obsSpan('trace-recovered', 'rec-docs', 'trace-recovered-root', {
      name: 'tool: fetch-docs',
      startedAt: at(31),
      endedAt: at(32),
      error: { name: 'HTTPError', config: { url: 'https://docs.example/a', apiKey: 'sk-cfg-secret' } },
    }),
    obsSpan('trace-recovered', 'rec-http', 'rec-docs', {
      name: 'http: GET /a',
      spanType: 'generic',
      startedAt: at(31),
      endedAt: at(32),
      error: {
        message: 'GET /a failed',
        details: { status: 404, headers: { authorization: 'Bearer sk-hdr-secret' } },
      },
    }),
    obsSpan('trace-recovered', 'rec-llm', 'trace-recovered-root', {
      name: 'llm: gpt-5-mini',
      spanType: 'model_generation',
      startedAt: at(33),
      endedAt: at(39),
      error: { message: 'Model call failed: context length exceeded' },
    }),
    // A list row as the Platform serves it: a status and an error preview serialized upstream, no error object.
    obsSpan('trace-preview', 'trace-preview-root', null, {
      name: 'agent run: Support',
      spanType: 'agent_run',
      entityType: 'agent',
      entityId: 'agent_support',
      startedAt: at(8),
      endedAt: at(9),
      status: 'error',
      errorPreview: '{"name":"GatewayError","apiKey":"sk-preview-secret","note":"upstream 502"}',
    }),
    // Nested: a step whose search tool failed and was recovered from, then whose model call failed it.
    ...nestedRun(),
    // The root wraps its tool's error; the later failed model call is not what it repeats.
    ...wrappedRun(),
    ...Array.from({ length: BULK_RUNS }, (_, n) =>
      obsSpan(`trace-bulk-${n}`, `trace-bulk-${n}-root`, null, {
        name: `agent run: Bulk ${LONG}`,
        spanType: 'agent_run',
        entityType: 'agent',
        entityId: 'agent_bulk',
        entityName: 'Bulk',
        startedAt: at(n),
        endedAt: at(n + 1),
        error: { message: `bulk ${n} failed` },
      }),
    ),
    obsSpan('trace-huge', 'huge-root', null, {
      name: 'workflow run: backfill',
      spanType: 'workflow_run',
      entityType: 'workflow_run',
      entityName: 'backfill',
      startedAt: at(0),
      endedAt: at(59),
      error: { message: 'x'.repeat(10_000) },
    }),
  ];
  const wide = Object.fromEntries(
    Array.from({ length: 5000 }, (_, n) => [`field${n}`, `value ${n} Bearer sk-huge-secret`]),
  );
  for (let n = 0; n < HUGE_SPANS; n++) {
    spans.push(
      obsSpan('trace-huge', `huge-${n}`, n < 10 ? 'huge-root' : `huge-${n % 10}`, {
        name: n % 3 === 0 ? `tool: step-${n}` : `step ${n}`,
        spanType: n % 3 === 0 ? 'tool_call' : n % 7 === 0 ? 'model_generation' : 'workflow_step',
        startedAt: at(n % 59),
        endedAt: at((n % 59) + 1),
        error:
          n < HUGE_ERRORS
            ? { message: `step ${n} failed: Authorization: Bearer sk-huge-secret ${'y'.repeat(10_000)}` }
            : null,
        input: n < HUGE_ERRORS ? wide : null,
        attributes: { model: 'gpt-5-mini', provider: 'openai', usage: { inputTokens: n, outputTokens: 1 } },
      }),
    );
  }
  for (let n = 0; n < DEEP_CHAIN; n++) {
    spans.push(
      obsSpan('trace-huge', `deep-${n}`, n === 0 ? 'huge-root' : `deep-${n - 1}`, {
        name: `deep step ${n} ${LONG}`,
        spanType: 'workflow_step',
        startedAt: at(0),
        endedAt: at(59),
        error: { message: 'x'.repeat(10_000) },
      }),
    );
  }
  // A malformed parent cycle, reachable from no root.
  for (const [spanId, parentSpanId] of [
    ['cycle-a', 'cycle-b'],
    ['cycle-b', 'cycle-a'],
  ] as const) {
    spans.push(
      obsSpan('trace-huge', spanId, parentSpanId, {
        name: spanId,
        startedAt: at(1),
        endedAt: at(2),
        error: { message: 'cycle' },
      }),
    );
  }
  const logs: Row[] = [
    {
      logId: 'l1',
      timestamp: at(41),
      level: 'error',
      message: 'lookup-order call failed: Authorization: Bearer sk-log-secret',
      traceId: 'trace-fail',
      spanId: 'fail-lookup',
    },
    {
      logId: 'l2',
      timestamp: at(12),
      level: 'info',
      message: 'calling lookup-order',
      traceId: 'trace-fail',
      spanId: 'fail-lookup',
    },
    ...Array.from({ length: 40 }, (_, n) => ({
      logId: `h${n}`,
      timestamp: at(n),
      level: 'error',
      message: `backfill error ${n} ${'z'.repeat(5000)}`,
      traceId: 'trace-huge',
    })),
  ];
  const scores: Row[] = [
    {
      scoreId: 's1',
      timestamp: at(46),
      traceId: 'trace-fail',
      scorerId: 'relevancy',
      scorerName: 'Answer relevancy',
      score: 0.1,
      reason: 'Never answered where the order is.',
      entityType: 'agent',
      entityName: 'Support',
    },
    {
      scoreId: 's2',
      timestamp: at(7),
      traceId: 'trace-ok',
      scorerId: 'relevancy',
      scorerName: 'Answer relevancy',
      score: 0.95,
      reason: 'Answered.',
      entityType: 'agent',
      entityName: 'Support',
    },
    {
      scoreId: 's3',
      timestamp: at(22),
      traceId: 'trace-pub',
      scorerId: 'relevancy',
      score: 0.2,
      reason: 'Off topic.',
      entityType: 'agent',
      entityName: 'Publisher',
    },
  ];
  for (let n = 0; n < BULK_SCORES; n++) {
    scores.push({
      scoreId: `bulk-score-${n}`,
      timestamp: at(n % 59),
      traceId: `trace-bulk-${n % BULK_RUNS}`,
      scorerId: 'relevancy',
      score: 0.05,
      reason: `Off ${LONG}`,
      entityType: 'agent',
      entityName: 'Bulk',
    });
  }
  return { spans, logs, scores };
}

/** The Platform's regional query service, reduced to what the assistant reads: bearer and project scoped, flat filters, status derived from each span. */
function mountObservability(app: Hono, observed: Array<{ path: string; query: Record<string, string> }>) {
  const { spans, logs, scores } = observabilityRows();
  const statusOf = (row: Row) => row.status ?? (row.error != null ? 'error' : row.endedAt ? 'success' : 'running');
  app.get(`/v1/projects/${PROJECT_ID}/environments`, c => c.json({ environments: [] }));
  app.use('/api/observability/*', async (c, next) => {
    observed.push({ path: c.req.path, query: Object.fromEntries(new URL(c.req.url).searchParams) });
    if (c.req.header('x-mastra-project-id') !== PROJECT_ID) return c.json({ error: 'project header missing' }, 400);
    await next();
  });
  const listed = (url: string) => {
    const {
      page = '0',
      perPage = '25',
      field: _f,
      direction: _d,
      ...filters
    } = Object.fromEntries(new URL(url).searchParams);
    const match = (row: Row) =>
      Object.entries(filters).every(([key, value]) => {
        if (value.startsWith('{')) {
          // A date range, as the client sends startedAt and timestamp windows.
          const range = JSON.parse(value) as { start?: string; end?: string };
          const at = Date.parse(String(row[key]));
          return (!range.start || at >= Date.parse(range.start)) && (!range.end || at <= Date.parse(range.end));
        }
        return (key === 'status' ? statusOf(row) : row[key]) === value;
      });
    const slice = (rows: Row[]) => ({
      pagination: {
        total: rows.length,
        page: Number(page),
        perPage: Number(perPage),
        hasMore: (Number(page) + 1) * Number(perPage) < rows.length,
      },
      rows: rows.slice(Number(page) * Number(perPage), (Number(page) + 1) * Number(perPage)),
    });
    return { match, slice };
  };
  const newest = (key: string) => (a: Row, b: Row) => String(b[key]).localeCompare(String(a[key]));
  app.get('/api/observability/traces', c => {
    const { match, slice } = listed(c.req.url);
    const { pagination, rows } = slice(
      spans.filter(row => row.parentSpanId === null && match(row)).sort(newest('startedAt')),
    );
    return c.json({ pagination, spans: rows });
  });
  app.get('/api/observability/traces/:traceId/light', c => {
    const found = spans.filter(row => row.traceId === c.req.param('traceId'));
    if (!found.length) return c.json({ error: 'Trace not found' }, 404);
    return c.json({ spans: found.map(({ input: _i, output: _o, attributes: _a, metadata: _m, ...light }) => light) });
  });
  app.get('/api/observability/traces/:traceId/spans/:spanId', c => {
    const found = spans.find(row => row.traceId === c.req.param('traceId') && row.spanId === c.req.param('spanId'));
    return found ? c.json({ span: found }) : c.json({ error: 'Span not found' }, 404);
  });
  app.get('/api/observability/logs', c => {
    const { match, slice } = listed(c.req.url);
    const { pagination, rows } = slice(logs.filter(match).sort(newest('timestamp')));
    return c.json({ pagination, logs: rows });
  });
  app.get('/api/observability/scores', c => {
    const { match, slice } = listed(c.req.url);
    const { pagination, rows } = slice(scores.filter(match).sort(newest('timestamp')));
    return c.json({ pagination, scores: rows });
  });
}

/** The managed-agents routes the assistant's tools reach: agent list, details and partial update. */
async function startPlatform() {
  const seedAgents = () => ({
    agent_support: {
      name: 'Support',
      description: 'Answers billing questions. Docs: https://user:hunter2@internal.example/support',
      instructions: 'Answer billing questions.',
      storedInstructions: 'Answer billing questions.',
      provider: 'mastra',
      modelId: 'openai/gpt-5-mini',
      metadata: {} as Record<string, unknown>,
    },
    agent_publisher: {
      name: 'Publisher',
      description: 'Publishes releases.',
      instructions: 'Publish releases.',
      storedInstructions: 'Publish releases.',
      provider: 'mastra',
      modelId: 'openai/gpt-5-mini',
      metadata: {} as Record<string, unknown>,
    },
    agent_bulk: {
      name: 'Bulk',
      description: 'Fails a lot.',
      instructions: 'Process the queue.',
      storedInstructions: 'Process the queue.',
      provider: 'mastra',
      modelId: 'openai/gpt-5-mini',
      metadata: {} as Record<string, unknown>,
    },
  });
  let agents = seedAgents();
  const patches: Array<{ agentId: string; body: Record<string, unknown> }> = [];
  const reads: string[] = [];
  const sends: Array<{ route: 'send-message' | 'signals'; agentId: string; body: Record<string, unknown> }> = [];
  const creates: Array<Record<string, unknown>> = [];
  const observed: Array<{ path: string; query: Record<string, string> }> = [];
  /** Every request's method and path, to prove a tool only read. */
  const requests: string[] = [];
  const app = new Hono();

  app.use('*', async (c, next) => {
    requests.push(`${c.req.method} ${c.req.path}`);
    if (c.req.header('authorization') !== `Bearer ${TOKEN}`) return c.json({ error: 'unauthorized' }, 401);
    await next();
  });
  mountObservability(app, observed);
  app.get(`${PREFIX}/agents`, c => {
    reads.push('list');
    return c.json(
      Object.fromEntries(
        Object.entries(agents).map(([agentId, agent]) => [
          agentId,
          { name: agent.name, description: agent.description },
        ]),
      ),
    );
  });
  app.get(`${PREFIX}/agents/:agentId`, c => {
    const agent = agents[c.req.param('agentId') as keyof typeof agents];
    if (!agent) return c.json({ error: 'not found' }, 404);
    reads.push(c.req.param('agentId'));
    return c.json(agent);
  });
  app.patch(`${PREFIX}/agents/:agentId`, async c => {
    const agentId = c.req.param('agentId') as keyof typeof agents;
    const agent = agents[agentId];
    if (!agent) return c.json({ error: 'not found' }, 404);
    const body = (await c.req.json()) as Record<string, unknown>;
    patches.push({ agentId, body });
    if (typeof body.description === 'string') agent.description = body.description;
    if (typeof body.name === 'string') agent.name = body.name;
    if (typeof body.instructions === 'string') {
      agent.instructions = body.instructions;
      agent.storedInstructions = body.instructions;
    }
    return c.json({ ok: true });
  });

  app.post(`${PREFIX}/agents`, async c => {
    const body = (await c.req.json()) as Record<string, unknown>;
    creates.push(body);
    const agentId = `agent_${String(body.name).toLowerCase().replace(/\W+/g, '_')}`;
    const model = body.model as { name: string } | undefined;
    (agents as Record<string, (typeof agents)['agent_support']>)[agentId] = {
      name: String(body.name),
      description: String(body.description ?? ''),
      instructions: String(body.instructions),
      storedInstructions: String(body.instructions),
      provider: 'mastra',
      modelId: model?.name ?? 'openai/gpt-5-mini',
      metadata: {},
    };
    return c.json({ id: agentId, name: body.name });
  });

  for (const route of ['send-message', 'signals'] as const) {
    app.post(`${PREFIX}/agents/:agentId/${route}`, async c => {
      const agentId = c.req.param('agentId');
      if (!agents[agentId as keyof typeof agents]) return c.json({ error: 'not found' }, 404);
      sends.push({ route, agentId, body: (await c.req.json()) as Record<string, unknown> });
      return c.json({ accepted: true, runId: `run-${sends.length}` });
    });
  }

  const server = await new Promise<ServerType>(resolve => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(started));
  });
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    patches,
    reads,
    sends,
    creates,
    observed,
    requests,
    seed() {
      agents = seedAgents();
      patches.length = 0;
      reads.length = 0;
      sends.length = 0;
      creates.length = 0;
      observed.length = 0;
      requests.length = 0;
    },
    close: () => server.close(),
  };
}

let gateway: Awaited<ReturnType<typeof startGateway>>;
let platform: Awaited<ReturnType<typeof startPlatform>>;

const project = () =>
  new MastraProject({
    accessToken: TOKEN,
    projectId: PROJECT_ID,
    apiUrl: platform.apiUrl,
    observabilityEndpoints: { us: platform.apiUrl },
  });

const assistant = (confirm: (action: WorkstationAssistantAction) => Promise<boolean>) =>
  project().getAssistant({ confirm, gatewayUrl: gateway.url, gatewayApiKey: GATEWAY_KEY });

/** The last text the model sent, from the final gateway response in this scripted exchange. */
const run = async (who: ReturnType<typeof assistant>, prompt: string) => {
  const stream = await who.agent.stream(prompt);
  return await stream.text;
};

const sawToolResult = (call: GatewayCall) => call.messages.some(message => message.role === 'tool');

beforeAll(async () => {
  gateway = await startGateway();
  platform = await startPlatform();
});
afterAll(() => {
  gateway.close();
  platform.close();
});
beforeEach(() => {
  platform.seed();
  gateway.calls.length = 0;
});

describe('workstation assistant', () => {
  it('sends the Gateway the provider/model id when MASTRA_GATEWAY_API_KEY is set in the environment', async () => {
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'msk_from_the_shell');
    try {
      gateway.setScript(() => ({ text: 'Hello.' }));
      await run(
        assistant(() => Promise.resolve(true)),
        'Hi',
      );
      expect(gateway.calls[0]!.model).toBe('openai/gpt-5-mini');
      expect(gateway.calls[0]!.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('answers from a read tool, with inference on the Gateway and reads on the SDK transport', async () => {
    gateway.setScript(messages =>
      messages.some(message => message.role === 'tool')
        ? { text: 'You have 2 agents: Support and Publisher.' }
        : { toolCall: { name: 'list_agents', arguments: {} } },
    );
    const text = await run(
      assistant(() => Promise.resolve(true)),
      'Which agents does this project have?',
    );

    expect(text).toContain('Support');
    expect(text).toContain('Publisher');
    // Two model turns: the tool call, then the answer after the tool result.
    expect(gateway.calls.length).toBe(2);
    expect(gateway.calls[0]!.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    expect(gateway.calls[0]!.model).toBe('openai/gpt-5-mini');
    expect(gateway.calls[0]!.toolNames).toContain('list_agents');
    expect(gateway.calls[0]!.toolNames).toContain('update_agent_config');
    // The read went to the Platform stand-in through the SDK, not through the gateway.
    expect(platform.reads).toContain('list');
  });

  it('sends the full Gateway model id when MASTRA_GATEWAY_API_KEY is set in the environment', async () => {
    const saved = process.env.MASTRA_GATEWAY_API_KEY;
    process.env.MASTRA_GATEWAY_API_KEY = 'env-gateway-key';
    try {
      gateway.setScript(() => ({ text: 'Hello.' }));
      await run(
        assistant(() => Promise.resolve(true)),
        'Hi.',
      );
      expect(gateway.calls[0]!.model).toBe('openai/gpt-5-mini');
      expect(gateway.calls[0]!.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
    } finally {
      if (saved === undefined) delete process.env.MASTRA_GATEWAY_API_KEY;
      else process.env.MASTRA_GATEWAY_API_KEY = saved;
    }
  });

  it('masks structured secrets and URL credentials before tool results reach the model', async () => {
    gateway.setScript(messages =>
      messages.some(message => message.role === 'tool')
        ? { text: 'Listed.' }
        : { toolCall: { name: 'list_agents', arguments: {} } },
    );
    await run(
      assistant(() => Promise.resolve(true)),
      'List the agents.',
    );

    const followUp = gateway.calls.find(sawToolResult);
    expect(followUp).toBeDefined();
    const wire = JSON.stringify(followUp!.messages);
    expect(wire).not.toContain('hunter2');
    expect(wire).toContain('//[redacted]@internal.example');

    expect(redactForModel({ apiKey: 'k', connectionString: 'c', name: 'ok' })).toEqual({
      apiKey: '[redacted]',
      connectionString: '[redacted]',
      name: 'ok',
    });
  });

  it('masks auth header values and credential parameters in text, and leaves prose alone', () => {
    expect(redactForModel('upstream said Authorization: Bearer sk-abc123def456')).toBe(
      'upstream said Authorization: Bearer [redacted]',
    );
    expect(redactForModel('Basic dXNlcjpwYXNzd29yZA==')).toBe('Basic [redacted]');
    expect(redactForModel('GET /hook?id=7&access_token=tok-1&x=2')).toBe('GET /hook?id=7&access_token=[redacted]&x=2');
    expect(redactForModel('rejected: authorization=sk-plain-secret; retrying')).toBe(
      'rejected: authorization=[redacted]; retrying',
    );
    expect(redactForModel('Cookie: session=abc')).toBe('Cookie: [redacted]');
    // A cookie header carries several credentials; all of them go.
    expect(redactForModel('Cookie: _ga=GA1.2.3; session=SECRET-1\nnext line')).toBe('Cookie: [redacted]\nnext line');
    expect(redactForModel('upstream said Authorization: Token abcdef')).toBe(
      'upstream said Authorization: Token [redacted]',
    );
    expect(redactForModel('X-Api-Key: k3y-0123456789')).toBe('X-Api-Key: [redacted]');
    // Clients that copy an OAuth token_type write the scheme in lowercase.
    expect(redactForModel('authorization: bearer eyJhbGciOi.eyJzdWIi.sig')).toBe('authorization: bearer [redacted]');
    expect(redactForModel('Authorization=bearer xyz')).toBe('Authorization=bearer [redacted]');
    // A loose log or template quotes a secret's name but not its value; the value is masked, a scheme kept.
    expect(redactForModel('{"Authorization": Bearer sk-live-123, "host": "x"}')).toBe(
      '{"Authorization": Bearer [redacted], "host": "x"}',
    );
    expect(
      redactForModel(
        '{"api_key": sk-live-abc123, "Authorization": bearer\t\t\t\t\t\t\t\t\t\t\t\t\teyJhbGciOi.x.y, "x-api-key": nullsk-9}',
      ),
    ).toBe(
      '{"api_key": [redacted], "Authorization": bearer\t\t\t\t\t\t\t\t\t\t\t\t\t[redacted], "x-api-key": [redacted]}',
    );
    // Usage counts explain failures such as an exceeded context; they aren't credentials.
    expect(redactForModel('{"usage":{"inputTokens":512,"max_tokens":1024,"tokenCount":9},"tokens":["t1"]}')).toBe(
      '{"usage":{"inputTokens":512,"max_tokens":1024,"tokenCount":9},"tokens":[redacted]}',
    );
    expect(redactForModel({ promptTokens: 7, accessToken: 'a' })).toEqual({
      promptTokens: 7,
      accessToken: '[redacted]',
    });
    // Inside a logged object, the cookie's value ends at its quote and the rest of the record stays.
    expect(redactForModel("headers: { cookie: 'a=1; s=2', host: 'x' } -> 502 upstream timeout")).toBe(
      "headers: { cookie: '[redacted]', host: 'x' } -> 502 upstream timeout",
    );
    // Non-string values under secret names are masked whole; a null says nothing and stays.
    expect(
      redactForModel(
        '{"password":123456,"credentials":{"username":"u","pass":"p}"},"tokens":["t1","t2"],"privateKey":null,"ok":1}',
      ),
    ).toBe('{"password":[redacted],"credentials":[redacted],"tokens":[redacted],"privateKey":null,"ok":1}');
    expect(redactForModel('{"ok":1, "id":"a","password":42}')).toBe('{"ok":1, "id":"a","password":[redacted]}');
    expect(redactForModel('{"private_key":"-----BEGIN KEY-----","passphrase":"p4ss","pwd":"x"}')).toBe(
      '{"private_key":"[redacted]","passphrase":"[redacted]","pwd":"[redacted]"}',
    );
    expect(redactForModel('{"b":"{\\"accessKey\\":{\\"id\\":\\"AK\\"},\\"ok\\":1}"}')).toBe(
      '{"b":"{\\"accessKey\\":[redacted],\\"ok\\":1}"}',
    );
    expect(redactForModel('GET https://maps.example/geo?key=AIzaSyA0&q=x')).toBe(
      'GET https://maps.example/geo?key=[redacted]&q=x',
    );
    expect(redactForModel('GET /a?sortKey=n&cacheKey=c&api_key=k1&apiKey=k2&idempotency_key=i')).toBe(
      'GET /a?sortKey=n&cacheKey=c&api_key=[redacted]&apiKey=[redacted]&idempotency_key=[redacted]',
    );
    expect(redactForModel('Bearer eyJhbGciOi.eyJzdWIi.c2lnbmF0dXJl')).toBe('Bearer [redacted]');
    // A preview cut short upstream leaves a member with no closing quote.
    expect(
      redactForModel('{"name":"HTTPError","config":{"url":"https://docs.example/a","apiKey":"sk-proj-abcdefghijklmn…'),
    ).toBe('{"name":"HTTPError","config":{"url":"https://docs.example/a","apiKey":"[redacted]');
    // JSON serialized again inside another string escapes its quotes.
    expect(redactForModel('{"body":"{\\"apiKey\\":\\"sk-esc-secret\\",\\"ok\\":1}","status":502}')).toBe(
      '{"body":"{\\"apiKey\\":\\"[redacted]\\",\\"ok\\":1}","status":502}',
    );
    expect(redactForModel('GET /hook?sig=abc&author=ann&design=v2&X-Amz-Signature=f00')).toBe(
      'GET /hook?sig=[redacted]&author=ann&design=v2&X-Amz-Signature=[redacted]',
    );
    expect(redactForModel('{"name":"E","config":{"apiKey":"sk-\\"q","url":"https://a"}}')).toBe(
      '{"name":"E","config":{"apiKey":"[redacted]","url":"https://a"}}',
    );
    for (const prose of [
      'Basic read-only access for every agent.',
      'Bearer token-based auth is configured per environment.',
      '## Basic responsibilities',
      'Answer basic questions about billing.',
      'Use Bearer tokens for the API.',
      'Basic plan customers get email support.',
      'Bearer authentication is configured per environment.',
      'Answer basic follow-up questions yourself.',
      'Escalate anything beyond Basic troubleshooting.',
      'We offer Basic support. Bearer authentication.',
      'Authorization: only managers approve refunds.',
      '**Authorization:** a lead signs off.',
      'Visit /docs?author=ann&design=v2 for more.',
      'Authorization: basic users can only read.',
    ]) {
      expect(redactForModel(prose)).toBe(prose);
    }
  });

  it('masks long text in bounded time', () => {
    for (const hostile of [
      `${'\\'.repeat(100_000)}"`,
      `{${'"pwd":{'.repeat(20_000)}`,
      `{${'"pwd":1,'.repeat(20_000)}}`,
      `?${'auth;'.repeat(50_000)}${'Bearer '.repeat(10_000)}${'a'.repeat(100_000)}`,
    ]) {
      const started = performance.now();
      const masked = String(redactForModel(hostile));
      expect(performance.now() - started).toBeLessThan(500);
      expect(masked.length).toBeLessThanOrEqual(2000);
    }
  });

  it('cuts off nesting too deep to describe instead of overflowing', () => {
    let nested: Record<string, unknown> = { leaf: 'Bearer sk-deep-secret-123' };
    for (let n = 0; n < 10_000; n++) nested = { next: nested };
    const text = JSON.stringify(redactForModel(nested));
    expect(text).toContain('[nested too deep]');
    expect(text).not.toContain('sk-deep-secret');
  });

  it('asks before a change and writes nothing when the person declines', async () => {
    const actions: WorkstationAssistantAction[] = [];
    gateway.setScript(messages =>
      messages.some(message => message.role === 'tool')
        ? { text: 'Understood, leaving Support unchanged.' }
        : {
            toolCall: {
              name: 'update_agent_config',
              arguments: { agentId: 'agent_support', changes: { description: 'Pushy new description' } },
            },
          },
    );
    const text = await run(
      assistant(action => {
        actions.push(action);
        return Promise.resolve(false);
      }),
      'Change the Support agent description.',
    );

    expect(actions).toHaveLength(1);
    expect(actions[0]!.tool).toBe('update_agent_config');
    expect(actions[0]!.summary).toContain('Support');
    expect(platform.patches).toHaveLength(0);
    expect(text).toContain('unchanged');
    // The declined result reached the model so it can say so instead of retrying.
    const followUp = gateway.calls.find(sawToolResult);
    expect(JSON.stringify(followUp!.messages)).toContain('declined');
  });

  it('refuses to save instructions that carry a masked secret, without asking', async () => {
    const actions: WorkstationAssistantAction[] = [];
    gateway.setScript(messages =>
      messages.some(message => message.role === 'tool')
        ? { text: 'I left the instructions alone.' }
        : {
            toolCall: {
              name: 'update_agent_config',
              arguments: {
                agentId: 'agent_support',
                changes: { instructions: 'Call the API with Authorization: Bearer [redacted]. Be terse.' },
              },
            },
          },
    );
    await run(
      assistant(action => {
        actions.push(action);
        return Promise.resolve(true);
      }),
      'Make Support terse.',
    );

    expect(actions).toHaveLength(0);
    expect(platform.patches).toHaveLength(0);
    expect(JSON.stringify(gateway.calls.find(sawToolResult)!.messages)).toContain('configuration editor');
  });

  it.each([
    ['a secret it read masked', 'Call the queue API with Authorization: Bearer sk-queue-0123456.'],
    ['text cut at the read limit', `Process the queue. ${'Keep going. '.repeat(200)}Never drop a job.`],
  ])('refuses to rewrite instructions holding %s, even when the rewrite drops the marker', async (_, stored) => {
    const support = await project().getAgent('agent_support');
    await support.configuration.update(await support.configuration.read(), { instructions: stored });
    platform.patches.length = 0;
    const actions: WorkstationAssistantAction[] = [];
    // The model reads first, as it would, then rewrites anyway.
    gateway.setScript(messages => {
      const results = messages.filter(message => message.role === 'tool').length;
      if (results === 0) return { toolCall: { name: 'read_agent_config', arguments: { agentId: 'agent_support' } } };
      if (results === 1) {
        return {
          toolCall: {
            name: 'update_agent_config',
            arguments: { agentId: 'agent_support', changes: { instructions: 'Process the queue. Be terse.' } },
          },
        };
      }
      return { text: 'I left the instructions alone.' };
    });
    await run(
      assistant(action => {
        actions.push(action);
        return Promise.resolve(true);
      }),
      'Make Support terse.',
    );

    const read = gateway.calls.find(sawToolResult)!.messages.find(message => message.role === 'tool')!;
    expect(JSON.stringify(read.content)).toContain('instructionsEditable\\":false');
    expect(actions).toHaveLength(0);
    expect(platform.patches).toHaveLength(0);
    expect((await support.configuration.read()).instructions).toBe(stored);
    expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain('masked or cut');
  });

  it('makes an approved change and the stored value reads back through the SDK', async () => {
    gateway.setScript(messages =>
      messages.some(message => message.role === 'tool')
        ? { text: 'Done: Support now says it writes release notes.' }
        : {
            toolCall: {
              name: 'update_agent_config',
              arguments: { agentId: 'agent_support', changes: { description: 'Writes release notes.' } },
            },
          },
    );
    const text = await run(
      assistant(() => Promise.resolve(true)),
      'Update the Support agent description to say it writes release notes.',
    );

    expect(text).toContain('release notes');
    expect(platform.patches).toHaveLength(1);
    expect(platform.patches[0]!.agentId).toBe('agent_support');
    // Only the touched field is written.
    expect(Object.keys(platform.patches[0]!.body)).toEqual(['description']);
    const stored = await (await project().getAgent('agent_support')).configuration.read();
    expect(stored.description).toBe('Writes release notes.');
  });

  it('runs coding tasks through the coding host, asking before it starts or stops one', async () => {
    const started: unknown[] = [];
    let stopped = 0;
    const host = {
      describe: () => 'sandbox sb-1',
      start: async (task: unknown) => {
        started.push(task);
        return { runId: 'run-1', sandboxId: 'sb-1' };
      },
      list: async () => ({ runs: [{ runId: 'run-1', status: 'running', credential: GATEWAY_KEY }] }),
      stop: async () => {
        stopped++;
        return { stopped: 'run-1' };
      },
    };
    const asked: WorkstationAssistantAction[] = [];
    const answers = [false, true, true];
    const who = project().getAssistant({
      confirm: action => {
        asked.push(action);
        return Promise.resolve(answers.shift() ?? false);
      },
      gatewayUrl: gateway.url,
      gatewayApiKey: GATEWAY_KEY,
      coding: host,
    });
    const script = (call: { name: string; arguments: Record<string, unknown> }) =>
      gateway.setScript(messages => (messages.at(-1)?.role === 'tool' ? { text: 'Done.' } : { toolCall: call }));
    const task = { task: 'Fix the failing sum test', repoUrl: 'https://github.com/acme/app' };

    // Declined: nothing starts, and the model hears it was declined.
    script({ name: 'start_coding_task', arguments: task });
    await run(who, 'Fix the sum test in acme/app');
    expect(started).toHaveLength(0);
    expect(asked[0]).toMatchObject({ tool: 'start_coding_task', details: { ...task, autonomous: false } });
    expect(asked[0]!.summary).toBe(
      'Run Mastra Code in sandbox sb-1 on https://github.com/acme/app, asking before each edit and command',
    );
    expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain('declined');

    // Approved: the host starts it, and its result reaches the model redacted.
    script({ name: 'start_coding_task', arguments: { ...task, autonomous: true } });
    await run(who, 'Fix it, no need to ask');
    expect(started).toEqual([{ ...task, autonomous: true }]);
    expect(asked[1]!.summary).toContain(
      'approving every tool itself (inside the sandbox only; what it changes there persists for later runs)',
    );
    expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain('run-1');

    // Listing is a read: it doesn't ask. A credential field in what the host reports is masked.
    script({ name: 'list_coding_runs', arguments: {} });
    await run(who, 'How did it go?');
    expect(asked).toHaveLength(2);
    script({ name: 'stop_coding_task', arguments: {} });
    await run(who, 'Stop it');
    expect(asked[2]).toMatchObject({ tool: 'stop_coding_task', summary: 'Stop the coding run in sandbox sb-1' });
    expect(stopped).toBe(1);
    for (const call of gateway.calls) {
      expect(call.toolNames).toEqual(
        expect.arrayContaining(['start_coding_task', 'list_coding_runs', 'stop_coding_task']),
      );
      const wire = JSON.stringify(call.messages);
      expect(wire).toContain('You are Operator');
      // The key only travels as the bearer; no tool result carries it.
      expect(wire.split(GATEWAY_KEY)).toHaveLength(1);
    }
  });

  it('offers no coding tools without a coding host', async () => {
    gateway.setScript(() => ({ text: 'Hi.' }));
    await run(
      assistant(() => Promise.resolve(true)),
      'Hello',
    );
    expect(gateway.calls[0]!.toolNames).not.toContain('start_coding_task');
    expect(gateway.calls[0]!.toolNames).not.toContain('delegate_task');
    expect(gateway.calls[0]!.toolNames).not.toContain('signal_agent');
  });

  describe('with the person’s resource', () => {
    const fleet = (answers: boolean[], asked: WorkstationAssistantAction[]) =>
      project().getAssistant({
        confirm: action => {
          asked.push(action);
          return Promise.resolve(answers.shift() ?? false);
        },
        gatewayUrl: gateway.url,
        gatewayApiKey: GATEWAY_KEY,
        resourceId: 'user-ada',
      });
    const call = (name: string, args: Record<string, unknown>, text: string) =>
      gateway.setScript(messages =>
        messages.some(message => message.role === 'tool') ? { text } : { toolCall: { name, arguments: args } },
      );

    it('delegates a task into a new thread under the resource, naming the agent before it asks', async () => {
      const asked: WorkstationAssistantAction[] = [];
      call('delegate_task', { agentId: 'agent_publisher', task: 'Cut the 1.4 release notes.' }, 'Sent.');
      await run(fleet([true], asked), 'Have Publisher cut the release notes.');

      expect(asked).toHaveLength(1);
      expect(asked[0]!.summary).toContain('"Publisher" (agent_publisher)');
      expect(asked[0]!.summary).toContain('a new thread');
      expect(platform.sends).toHaveLength(1);
      const sent = platform.sends[0]!;
      expect(sent.route).toBe('send-message');
      expect(sent.agentId).toBe('agent_publisher');
      expect(sent.body.resourceId).toBe('user-ada');
      expect(sent.body.threadId).toBe(asked[0]!.details.threadId);
      expect(String(sent.body.threadId)).toMatch(/^delegation-/);
      expect(sent.body.message).toEqual({ contents: 'Cut the 1.4 release notes.' });
      // The model gets the thread id back so it can point the person at it.
      const result = JSON.stringify(gateway.calls.find(sawToolResult)!.messages);
      expect(result).toContain(String(sent.body.threadId));
      expect(result).toContain('run-1');
    });

    it('continues a named thread and sends nothing when declined', async () => {
      const asked: WorkstationAssistantAction[] = [];
      call(
        'delegate_task',
        { agentId: 'agent_support', task: 'Follow up on invoice 88.', threadId: 'thread-7' },
        'Left it.',
      );
      await run(fleet([false], asked), 'Tell Support to follow up.');

      expect(asked[0]!.summary).toContain('thread thread-7');
      expect(platform.sends).toHaveLength(0);
      expect(JSON.stringify(gateway.calls.find(sawToolResult)!.messages)).toContain('declined');
    });

    it('fails on an unknown agent before asking anything', async () => {
      const asked: WorkstationAssistantAction[] = [];
      call('delegate_task', { agentId: 'agent_ghost', task: 'Anything.' }, 'No such agent.');
      await run(fleet([true], asked), 'Delegate to ghost.');

      expect(asked).toHaveLength(0);
      expect(platform.sends).toHaveLength(0);
    });

    it('signals a thread, keeping the note for the next turn unless told to wake the agent', async () => {
      const asked: WorkstationAssistantAction[] = [];
      call('signal_agent', { agentId: 'agent_support', threadId: 'thread-7', text: 'The customer paid.' }, 'Noted.');
      await run(fleet([true, true], asked), 'Let Support know the customer paid.');
      call(
        'signal_agent',
        { agentId: 'agent_support', threadId: 'thread-7', text: 'Close it out now.', ifIdle: 'wake' },
        'Woken.',
      );
      await run(fleet([true], asked), 'Wake Support to close it.');

      expect(asked.map(action => action.summary)).toEqual([
        'Send a user-message signal to agent "Support" (agent_support) in thread thread-7; an idle thread keeps it for the next turn',
        'Send a user-message signal to agent "Support" (agent_support) in thread thread-7; an idle thread starts a turn',
      ]);
      expect(platform.sends.map(send => [send.route, send.body.ifIdle])).toEqual([
        ['signals', { behavior: 'persist' }],
        ['signals', { behavior: 'wake' }],
      ]);
      expect(platform.sends[0]!.body).toMatchObject({
        resourceId: 'user-ada',
        threadId: 'thread-7',
        signal: { type: 'user-message', contents: 'The customer paid.' },
      });
    });

    it('sends typed context into a run, with its tag and attributes, and no thread', async () => {
      const asked: WorkstationAssistantAction[] = [];
      call(
        'signal_agent',
        {
          agentId: 'agent_publisher',
          runId: 'run-42',
          type: 'reactive',
          tagName: 'ci-result',
          attributes: { branch: 'main', failed: 3 },
          text: 'CI failed on main: 3 tests failed.',
          ifActive: 'persist',
        },
        'Told it.',
      );
      await run(fleet([true], asked), 'Tell the Publisher run that CI failed.');

      expect(asked[0]!.summary).toBe('Send a reactive signal to agent "Publisher" (agent_publisher) in run run-42');
      expect(platform.sends).toHaveLength(1);
      expect(platform.sends[0]!.body).toEqual({
        runId: 'run-42',
        signal: {
          type: 'reactive',
          tagName: 'ci-result',
          attributes: { branch: 'main', failed: 3 },
          contents: 'CI failed on main: 3 tests failed.',
        },
        ifActive: { behavior: 'persist' },
      });
    });

    it('refuses a signal that names both a thread and a run, or neither, before asking', async () => {
      const asked: WorkstationAssistantAction[] = [];
      for (const target of [{ threadId: 'thread-7', runId: 'run-42' }, {}]) {
        call('signal_agent', { agentId: 'agent_support', text: 'Hello.', ...target }, 'Could not.');
        await run(fleet([true], asked), 'Signal Support.');
        expect(JSON.stringify(gateway.calls.find(sawToolResult)!.messages)).toContain(
          'exactly one of threadId or runId',
        );
        gateway.calls.length = 0;
      }
      expect(asked).toHaveLength(0);
      expect(platform.sends).toHaveLength(0);
    });
  });

  describe('creating agents', () => {
    const creator = (answers: boolean[], asked: WorkstationAssistantAction[]) =>
      assistant(action => {
        asked.push(action);
        return Promise.resolve(answers.shift() ?? false);
      });
    const call = (args: Record<string, unknown>) =>
      gateway.setScript(messages =>
        messages.some(message => message.role === 'tool')
          ? { text: 'Done.' }
          : { toolCall: { name: 'create_agent', arguments: args } },
      );
    const triage = {
      name: 'Triage',
      instructions: 'Sort incoming tickets by urgency.',
      description: 'Sorts tickets.',
      model: 'anthropic/claude-sonnet-4-5',
      builtinTools: ['list_agents'],
    };

    it('creates the agent once approved, and the new agent can be read back', async () => {
      const asked: WorkstationAssistantAction[] = [];
      call(triage);
      await run(creator([true], asked), 'Make a triage agent.');

      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        tool: 'create_agent',
        summary: 'Create agent "Triage" on anthropic/claude-sonnet-4-5 in this project',
      });
      expect(platform.creates).toEqual([
        {
          name: 'Triage',
          instructions: 'Sort incoming tickets by urgency.',
          description: 'Sorts tickets.',
          model: { provider: 'mastra', name: 'anthropic/claude-sonnet-4-5' },
          builtinTools: ['list_agents'],
        },
      ]);
      expect(JSON.stringify(gateway.calls.find(sawToolResult)!.messages)).toContain('agent_triage');
      const created = await project().getAgent('agent_triage');
      expect(created.name).toBe('Triage');
    });

    it('creates nothing when declined, or when the instructions carry a masked secret', async () => {
      const asked: WorkstationAssistantAction[] = [];
      call(triage);
      await run(creator([false], asked), 'Make a triage agent.');
      expect(asked).toHaveLength(1);
      expect(JSON.stringify(gateway.calls.find(sawToolResult)!.messages)).toContain('declined');

      gateway.calls.length = 0;
      call({ ...triage, instructions: `Use key ${REDACTED}.` });
      await run(creator([true], asked), 'Copy Support into a new agent.');
      expect(asked).toHaveLength(1);
      expect(JSON.stringify(gateway.calls.find(sawToolResult)!.messages)).toContain('marker read tools leave');
      expect(platform.creates).toHaveLength(0);
    });
  });

  describe('diagnosing from observability data', () => {
    /** Has the model call one tool, then returns the result as the Gateway received it, and the whole exchange. */
    const toolResult = async (name: string, args: Record<string, unknown>) => {
      const asked: WorkstationAssistantAction[] = [];
      gateway.calls.length = 0;
      gateway.setScript(messages =>
        messages.some(message => message.role === 'tool') ? { text: 'Done.' } : { toolCall: { name, arguments: args } },
      );
      await run(
        assistant(action => {
          asked.push(action);
          return Promise.resolve(true);
        }),
        `Run ${name}.`,
      );
      const followUp = gateway.calls.find(sawToolResult)!;
      const message = followUp.messages.find(entry => entry.role === 'tool')!;
      const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
      return { result: JSON.parse(content) as Record<string, any>, wire: JSON.stringify(followUp.messages), asked };
    };
    const expectNoSecrets = (wire: string) => {
      for (const secret of PLANTED) expect(wire).not.toContain(secret);
    };
    /** Every request the tool made was a read. */
    const expectReadsOnly = () => {
      expect(platform.requests.length).toBeGreaterThan(0);
      expect(platform.requests.filter(request => !request.startsWith('GET '))).toEqual([]);
    };

    it('lists an agent’s failed runs and its low scores, reading nothing else', async () => {
      const { result, wire, asked } = await toolResult('list_failing_runs', {
        agentId: 'agent_support',
        scoreBelow: 0.5,
      });

      expect(result.runs.rows).toEqual([
        {
          traceId: 'trace-recovered',
          name: 'agent run: Support',
          agent: 'Support',
          startedAt: at(30),
          durationMs: 10_000,
          error: 'Model call failed: context length exceeded',
        },
        {
          traceId: 'trace-fail',
          name: 'agent run: Support',
          agent: 'Support',
          startedAt: at(10),
          durationMs: 35_000,
          error: 'Tool lookup-order failed',
        },
        {
          traceId: 'trace-preview',
          name: 'agent run: Support',
          agent: 'Support',
          startedAt: at(8),
          durationMs: 1_000,
          // A preview serialized upstream is masked by its JSON member names.
          error: '{"name":"GatewayError","apiKey":"[redacted]","note":"upstream 502"}',
        },
      ]);
      expect(result.lowScores).toMatchObject({ below: 0.5, scanned: 2, moreLow: false });
      expect(result.lowScores.rows).toEqual([
        expect.objectContaining({ traceId: 'trace-fail', scorer: 'Answer relevancy', score: 0.1 }),
      ]);
      const [traces, scores] = platform.observed;
      expect(traces!.query).toMatchObject({ status: 'error', entityType: 'agent', entityId: 'agent_support' });
      expect(traces!.query).not.toHaveProperty('environment');
      expect(scores!.query).toMatchObject({ entityName: 'Support' });
      expect(asked).toEqual([]);
      expectReadsOnly();
      expectNoSecrets(wire);
    });

    it('windows failed runs and scores by time, and says a managed agent’s runs ignore the environment', async () => {
      // Pinned between the fixture's Support runs (09:00:08 to 09:00:30 UTC) so a window can split them.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-14T09:30:20Z') });
      try {
        const { result } = await toolResult('list_failing_runs', {
          agentId: 'agent_support',
          environmentId: 'env_prod',
          withinHours: 0.5,
          scoreBelow: 0.5,
        });

        expect(result.since).toBe('2026-12-14T09:00:20.000Z');
        expect(result.runs.rows.map((row: { traceId: string }) => row.traceId)).toEqual(['trace-recovered']);
        // trace-fail's low score was written at 09:00:46, inside the window; trace-ok's, at 09:00:07, isn't scanned.
        expect(result.lowScores).toMatchObject({ scanned: 1 });
        expect(result.lowScores.rows).toEqual([expect.objectContaining({ traceId: 'trace-fail', score: 0.1 })]);
        expect(result.environmentIgnored).toMatch(/carry no environment/);
        const [traces, scores] = platform.observed.filter(request => !/environments/.test(request.path));
        expect(traces!.query).not.toHaveProperty('environment');
        expect(JSON.parse(traces!.query.startedAt!)).toMatchObject({ start: '2026-12-14T09:00:20.000Z' });
        expect(JSON.parse(scores!.query.timestamp!)).toMatchObject({ start: '2026-12-14T09:00:20.000Z' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('pages failed runs and low scores, capping each and clipping long names', async () => {
      const { result, wire } = await toolResult('list_failing_runs', { agentId: 'agent_bulk', scoreBelow: 0.5 });

      expect(result.runs.rows).toHaveLength(20);
      expect(result.runs.hasMore).toBe(true);
      expect(result.lowScores).toMatchObject({ scanned: 100, moreLow: true, hasMore: true });
      expect(result.lowScores.rows).toHaveLength(20);
      for (const row of result.runs.rows) expect(row.name.length).toBeLessThanOrEqual(160);
      for (const row of result.lowScores.rows) expect(row.reason.length).toBeLessThanOrEqual(2000);
      expect(wire.length).toBeLessThan(60_000);

      const next = await toolResult('list_failing_runs', { agentId: 'agent_bulk', scoreBelow: 0.5, page: 1 });
      expect(next.result.runs).toMatchObject({ page: 1, hasMore: false });
      expect(next.result.runs.rows).toHaveLength(BULK_RUNS - 20);
      expect(next.result.lowScores).toMatchObject({ scanned: BULK_SCORES - 100, hasMore: false });
    });

    it('says an unknown agent is unknown before reading any traces', async () => {
      const { result } = await toolResult('list_failing_runs', { agentId: 'agent_nobody' });

      expect(result).toEqual({
        failed: true,
        message: 'No agent agent_nobody in this project; list_agents names them',
      });
      expect(result).not.toHaveProperty('runs');
      expect(platform.observed).toEqual([]);
    });

    it('follows a run’s failure down to its span, with the calls around it, its model usage, logs and score', async () => {
      const { result, wire, asked } = await toolResult('inspect_failure', { traceId: 'trace-fail' });

      expect(result.finding).toBe(
        'agent run: Support failed at tool: lookup-order: Order service timed out after 30000ms (THIRD_PARTY).',
      );
      expect(result).toMatchObject({ status: 'error', agent: 'Support', spanCount: 4, errorCount: 2 });
      expect(result.errors[0]).toMatchObject({
        spanId: 'fail-lookup',
        path: ['agent run: Support', 'tool: lookup-order'],
        onFailurePath: true,
        durationMs: 30_000,
        around: [expect.objectContaining({ spanId: 'fail-customer', status: 'success' })],
      });
      expect(result.errors[0].input).toContain('"apiKey":"[redacted]"');
      expect(result.errors[0].input).toContain('hook?token=[redacted]');
      expect(result.errors[1]).toMatchObject({
        spanId: 'trace-fail-root',
        error: 'Tool lookup-order failed',
        onFailurePath: true,
      });
      expect(result.slowest[0]).toMatchObject({ spanId: 'fail-lookup', shareOfRun: 0.86 });
      expect(result.models).toEqual([
        {
          spanId: 'fail-llm',
          name: 'llm: gpt-5-nano',
          model: 'openai/gpt-5-nano',
          usage: { input: 9000, output: 50, total: 9050 },
        },
      ]);
      expect(result.heaviestModelCall).toBe('fail-llm');
      expect(result.modelCalls).toBe(1);
      expect(result.logs).toEqual([
        {
          at: at(41),
          level: 'error',
          message: 'lookup-order call failed: Authorization: Bearer [redacted]',
          spanId: 'fail-lookup',
        },
      ]);
      expect(result.scores).toEqual([expect.objectContaining({ scorer: 'Answer relevancy', score: 0.1 })]);
      expect(asked).toEqual([]);
      expectReadsOnly();
      expectNoSecrets(wire);
    });

    it('blames the failure the run ended on, not a deeper one it went on past', async () => {
      const { result, wire } = await toolResult('inspect_failure', { traceId: 'trace-recovered' });

      expect(result.finding).toBe(
        'agent run: Support failed at llm: gpt-5-mini: Model call failed: context length exceeded. 2 other spans also failed, off that path.',
      );
      // The cause, then the failures off its path; the root only repeats the cause's error.
      expect(result.errors.map((error: { spanId: string }) => error.spanId)).toEqual([
        'rec-llm',
        'rec-docs',
        'rec-http',
      ]);
      expect(result.errors[1]).toMatchObject({
        onFailurePath: false,
        path: ['agent run: Support', 'tool: fetch-docs'],
      });
      // An error object without a message is redacted by key before it becomes text.
      expect(result.errors[1].error).toContain('"apiKey":"[redacted]"');
      expect(result.errors[1].error).toContain('https://docs.example/a');
      // Slowest lists the spans doing the work, not the wrappers around them.
      expect(result.slowest.map((span: { spanId: string }) => span.spanId)).toEqual(['rec-llm', 'rec-http']);
      expectNoSecrets(wire);
    });

    it('keeps a nested failure the run went on past ahead of the ancestors that repeat the cause', async () => {
      const { result } = await toolResult('inspect_failure', { traceId: 'trace-nested' });

      expect(result.finding).toBe(
        'agent run: Nested failed at llm: gpt-5-mini via step: answer: Model call failed: rate limited. 1 other span also failed, off that path.',
      );
      expect(result.errors).toEqual([
        expect.objectContaining({ spanId: 'nest-llm', onFailurePath: true }),
        expect.objectContaining({
          spanId: 'nest-search',
          onFailurePath: false,
          error: 'search returned 500',
          path: ['agent run: Nested', 'step: answer', 'tool: search'],
        }),
        expect.objectContaining({ spanId: 'nest-step', onFailurePath: true }),
      ]);
    });

    it('follows the failed child whose error the parent wraps, not just the last one to fail', async () => {
      const { result } = await toolResult('inspect_failure', { traceId: 'trace-wrapped' });

      expect(result.finding).toBe(
        'agent run: Wrapped failed at tool: lookup: lookup timed out. 1 other span also failed, off that path.',
      );
      expect(
        result.errors.map((error: { spanId: string; onFailurePath: boolean }) => [error.spanId, error.onFailurePath]),
      ).toEqual([
        ['wrap-lookup', true],
        ['wrap-llm', false],
        ['wrap-root', true],
      ]);
    });

    it('carries an error’s details, redacted by key, beside its message', () => {
      expect(
        errorText({
          message: 'GET /a failed',
          details: { status: 404, headers: { authorization: 'Bearer sk-hdr-secret' } },
        }),
      ).toBe('GET /a failed · details {"status":404,"headers":{"authorization":"[redacted]"}}');
    });

    it('masks a secret in the finding before quoting a long error short', () => {
      // Clipped first, the token would be cut below the length that marks it as a credential.
      const error = `${'x'.repeat(385)} Bearer sk-abcdefgh123 and more`;
      const step = { spanId: 's', name: 'tool: t', spanType: 'tool_call', status: 'error', durationMs: 1 };
      const finding = findingFor({ name: 'agent run: A', status: 'error' }, {
        root: step,
        cause: step,
        errors: [{ ...step, error, path: ['tool: t'], startedAt: null, onFailurePath: true, around: [] }],
        errorCount: 1,
        offPathErrors: 0,
        pathCut: false,
      } as unknown as FailureEvidence);
      expect(finding).not.toContain('sk-a');
      expect(finding).toContain('Bearer [redac');
    });

    it('keeps the evidence bounded on an oversized trace, reading few span details', async () => {
      const { result, wire } = await toolResult('inspect_failure', { traceId: 'trace-huge' });

      expect(result.spanCount).toBe(HUGE_SPANS + DEEP_CHAIN + 2 + 1);
      expect(result.errorCount).toBe(HUGE_ERRORS + DEEP_CHAIN + 2 + 1);
      expect(result.errors).toHaveLength(3);
      // The failure is followed down the chain that carries the root's error, as deep as the cap allows,
      // and the finding says where it stopped without losing its last clause to a long error.
      expect(result.errors[0]).toMatchObject({ onFailurePath: true });
      expect(result.finding).toMatch(
        /other spans also failed, off that path\. The failure path was followed 256 spans down and stops there; failed spans go deeper\.$/,
      );
      expect(result.errors[0].name).toMatch(/^deep step \d+ n+…$/);
      expect(result.errors[0].path[0]).toBe('workflow run: backfill');
      expect(result.errors[0].path[1]).toBe('…');
      for (const error of result.errors) {
        expect(error.name.length).toBeLessThanOrEqual(160);
        expect(error.error.length).toBeLessThanOrEqual(2000);
        expect(error.input?.length ?? 0).toBeLessThanOrEqual(2000);
        expect(error.around.length).toBeLessThanOrEqual(5);
        expect(error.path.length).toBeLessThanOrEqual(6);
        for (const name of error.path) expect(name.length).toBeLessThanOrEqual(160);
      }
      expect(result.finding.length).toBeLessThanOrEqual(2000);
      expect(result.slowest).toHaveLength(3);
      expect(result.models.length).toBeLessThanOrEqual(5);
      expect(result.logs).toHaveLength(5);
      const details = platform.observed.filter(request => /\/spans\//.test(request.path));
      expect(details.length).toBeLessThanOrEqual(8);
      expect(wire.length).toBeLessThan(60_000);
      expectReadsOnly();
      expectNoSecrets(wire);
    });

    it('keeps a comparison bounded against an oversized trace', async () => {
      const { result, wire } = await toolResult('compare_runs', {
        failingTraceId: 'trace-huge',
        passingTraceId: 'trace-ok',
      });

      expect(result.compared).toBe(true);
      expect(result.steps.failing).toBe(HUGE_SPANS + DEEP_CHAIN + 2);
      expect(result.onlyInFailing).toHaveLength(10);
      for (const name of result.onlyInFailing) expect(name.length).toBeLessThanOrEqual(160);
      expect(wire.length).toBeLessThan(60_000);
      expectReadsOnly();
      expectNoSecrets(wire);
    });

    it('reports a trace the project doesn’t have as a failure the model can explain', async () => {
      const { result } = await toolResult('inspect_failure', { traceId: 'trace-missing' });

      expect(result).toMatchObject({ failed: true });
      expect(result.message).toMatch(/not found/i);
    });

    it('compares a failing run with the agent’s latest passing one: the step that parted, and the model change', async () => {
      const { result, wire, asked } = await toolResult('compare_runs', { failingTraceId: 'trace-fail' });

      expect(result).toMatchObject({
        compared: true,
        failing: { traceId: 'trace-fail', status: 'error' },
        passing: { traceId: 'trace-ok', status: 'success', pickedForYou: true },
        sameAgent: true,
        steps: { failing: 3, passing: 4 },
        errors: { failing: 2, passing: 0 },
        divergence: {
          index: 1,
          failing: { spanId: 'fail-lookup', status: 'error' },
          passing: { spanId: 'ok-lookup', status: 'success' },
          why: 'The same step failed in the failing run and succeeded in the passing one.',
        },
        onlyInFailing: [],
        onlyInPassing: [],
        models: { failing: ['openai/gpt-5-nano'], passing: ['openai/gpt-5-mini'], changed: true },
        modelUsage: { failing: 9050, passing: 850 },
      });
      const passingQuery = platform.observed.find(request => request.path === '/api/observability/traces')!.query;
      expect(passingQuery).toMatchObject({ status: 'success', entityId: 'agent_support' });
      expect(asked).toEqual([]);
      expectNoSecrets(wire);
    });

    it('asks for a passing run to compare a workflow run against, and compares the one named', async () => {
      const missing = await toolResult('compare_runs', { failingTraceId: 'trace-huge' });
      expect(missing.result.message).toBe(
        'workflow run: backfill is not an agent run, so no passing run can be picked for it; pass passingTraceId',
      );

      const named = await toolResult('compare_runs', { failingTraceId: 'trace-pub', passingTraceId: 'trace-ok' });
      expect(named.result).toMatchObject({
        passing: { traceId: 'trace-ok', pickedForYou: false },
        sameAgent: false,
        divergence: { index: 0, failing: null, why: 'The failing run stopped here; the passing run went on.' },
        onlyInPassing: ['tool: lookup-order', 'tool: fetch-customer'],
      });
    });
  });

  it('needs a Gateway API key and says how to get one', () => {
    const saved = process.env.MASTRA_GATEWAY_API_KEY;
    delete process.env.MASTRA_GATEWAY_API_KEY;
    try {
      expect(() => project().getAssistant({ confirm: () => Promise.resolve(false) })).toThrow(
        PlatformAssistantSetupError,
      );
      expect(() => project().getAssistant({ confirm: () => Promise.resolve(false) })).toThrow(/MASTRA_GATEWAY_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.MASTRA_GATEWAY_API_KEY = saved;
    }
  });
});
