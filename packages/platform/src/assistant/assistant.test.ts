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
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (c.req.header('authorization') !== `Bearer ${TOKEN}`) return c.json({ error: 'unauthorized' }, 401);
    await next();
  });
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
    seed() {
      agents = seedAgents();
      patches.length = 0;
      reads.length = 0;
      sends.length = 0;
    },
    close: () => server.close(),
  };
}

let gateway: Awaited<ReturnType<typeof startGateway>>;
let platform: Awaited<ReturnType<typeof startPlatform>>;

const project = () => new MastraProject({ accessToken: TOKEN, projectId: PROJECT_ID, apiUrl: platform.apiUrl });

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
