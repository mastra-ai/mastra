import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MastraProject, PlatformAssistantSetupError, redactForModel } from '../index';
import type { WorkstationAssistantAction } from '../index';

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
const PLANTED = ['sk-live-123', 'tok-999', 'sk-log-secret', 'sk-huge-secret', 'hunter2'];
/** Spans and error-span count in the oversized trace. */
const HUGE_SPANS = 2000;
const HUGE_ERRORS = 500;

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

/**
 * Two Support runs (one failing, one passing), a Publisher run and an oversized workflow trace,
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
  return { spans, logs, scores };
}

/** The Platform's regional query service, reduced to what the assistant reads: bearer and project scoped, flat filters, status derived from each span. */
function mountObservability(app: Hono, observed: Array<{ path: string; query: Record<string, string> }>) {
  const { spans, logs, scores } = observabilityRows();
  const statusOf = (row: Row) => (row.error != null ? 'error' : row.endedAt ? 'success' : 'running');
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
      Object.entries(filters).every(([key, value]) => (key === 'status' ? statusOf(row) : row[key]) === value);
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
  });
  let agents = seedAgents();
  const patches: Array<{ agentId: string; body: Record<string, unknown> }> = [];
  const reads: string[] = [];
  const sends: Array<{ route: 'send-message' | 'signals'; agentId: string; body: Record<string, unknown> }> = [];
  const observed: Array<{ path: string; query: Record<string, string> }> = [];
  const app = new Hono();

  app.use('*', async (c, next) => {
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
    observed,
    seed() {
      agents = seedAgents();
      patches.length = 0;
      reads.length = 0;
      sends.length = 0;
      observed.length = 0;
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
    expect(asked[1]!.summary).toContain('approving every tool itself (inside the sandbox only)');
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
        { agentId: 'agent_support', threadId: 'thread-7', text: 'Close it out now.', wake: true },
        'Woken.',
      );
      await run(fleet([true], asked), 'Wake Support to close it.');

      expect(asked.map(action => action.summary)).toEqual([
        'Signal agent "Support" (agent_support) in thread thread-7; an idle thread keeps it for the next turn',
        'Signal agent "Support" (agent_support) in thread thread-7; an idle thread starts a turn',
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

    it('lists an agent’s failed runs and its low scores, reading nothing else', async () => {
      const { result, wire, asked } = await toolResult('list_failing_runs', {
        agentId: 'agent_support',
        scoreBelow: 0.5,
      });

      expect(result.failed.rows).toEqual([
        {
          traceId: 'trace-fail',
          name: 'agent run: Support',
          agent: 'Support',
          startedAt: at(10),
          durationMs: 35_000,
          error: 'Tool lookup-order failed',
        },
      ]);
      expect(result.lowScores).toMatchObject({ below: 0.5, scanned: 2, moreLow: false });
      expect(result.lowScores.rows).toEqual([
        expect.objectContaining({ traceId: 'trace-fail', scorer: 'Answer relevancy', score: 0.1 }),
      ]);
      const [traces, scores] = platform.observed;
      expect(traces!.query).toMatchObject({ status: 'error', entityType: 'agent', entityId: 'agent_support' });
      expect(scores!.query).toMatchObject({ entityName: 'Support' });
      expect(asked).toEqual([]);
      expect(platform.patches).toEqual([]);
      expectNoSecrets(wire);
    });

    it('says an unknown agent is unknown before reading any traces', async () => {
      const { result } = await toolResult('list_failing_runs', { agentId: 'agent_nobody' });

      expect(result).toEqual({
        failed: true,
        message: 'No agent agent_nobody in this project; list_agents names them',
      });
      expect(platform.observed).toEqual([]);
    });

    it('finds where a run failed first, with the calls around it, its model usage, logs and score', async () => {
      const { result, wire, asked } = await toolResult('inspect_failure', { traceId: 'trace-fail' });

      expect(result.finding).toBe(
        'tool: lookup-order failed first under agent run: Support: Order service timed out after 30000ms (THIRD_PARTY). 2 spans failed in all.',
      );
      expect(result).toMatchObject({ status: 'error', agent: 'Support', spanCount: 4, errorCount: 2 });
      expect(result.errors[0]).toMatchObject({
        spanId: 'fail-lookup',
        path: ['agent run: Support', 'tool: lookup-order'],
        durationMs: 30_000,
        around: [expect.objectContaining({ spanId: 'fail-customer', status: 'success' })],
      });
      expect(result.errors[0].input).toContain('"apiKey":"[redacted]"');
      expect(result.errors[0].input).toContain('hook?token=[redacted]');
      expect(result.errors[1]).toMatchObject({ spanId: 'trace-fail-root', error: 'Tool lookup-order failed' });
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
      expectNoSecrets(wire);
    });

    it('keeps the evidence bounded on an oversized trace, reading few span details', async () => {
      const { result, wire } = await toolResult('inspect_failure', { traceId: 'trace-huge' });

      expect(result.spanCount).toBe(HUGE_SPANS + 1);
      expect(result.errorCount).toBe(HUGE_ERRORS + 1);
      expect(result.errors).toHaveLength(3);
      for (const error of result.errors) {
        expect(error.error.length).toBeLessThanOrEqual(2000);
        expect(error.input.length).toBeLessThanOrEqual(2000);
        expect(error.around.length).toBeLessThanOrEqual(5);
        expect(error.path.length).toBeLessThanOrEqual(6);
      }
      expect(result.slowest).toHaveLength(3);
      expect(result.models.length).toBeLessThanOrEqual(5);
      expect(result.logs).toHaveLength(5);
      const details = platform.observed.filter(request => /\/spans\//.test(request.path));
      expect(details.length).toBeLessThanOrEqual(8);
      expect(wire.length).toBeLessThan(60_000);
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
          why: 'The same step ended error in the failing run and success in the passing one.',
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
