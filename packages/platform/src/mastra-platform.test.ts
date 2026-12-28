import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { MastraClient } from '@mastra/client-js';
import { Agent } from '@mastra/core/agent';
import { FGADeniedError } from '@mastra/core/auth/ee';
import type { IFGAProvider } from '@mastra/core/auth/ee';
import { noopLogger } from '@mastra/core/logger';
import type { IMastraLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import type { ProcessInputStepArgs } from '@mastra/core/processors';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { MastraServer } from '@mastra/hono';
import { Memory } from '@mastra/memory';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MastraPlatform, MastraPlatformError, MastraProject, PlatformAgent, PlatformMemory } from './index';

const PROJECT_ID = 'proj_123';
// A project access token is a JWT naming its project; the Platform verifies the signature.
const ACCESS_TOKEN = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ teamId: 'org_1', projectId: PROJECT_ID })).toString('base64url')}.signature`;
const REPLY = 'Your invoice is in Billing > Invoices.';
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

type Part = Record<string, unknown> & { type: string };

function streamOf(parts: Part[]) {
  return {
    stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts] as never[]),
  };
}

/**
 * The model behind every managed agent in the stand-in: it looks the invoice up with a tool, then
 * answers. Asked for structured output it answers in JSON; asked to fail it throws.
 */
function invoiceModel(prompts: unknown[] = []) {
  return new MockLanguageModelV2({
    doStream: async options => {
      prompts.push(options.prompt);
      const prompt = JSON.stringify(options.prompt);
      if (prompt.includes('Fail please')) throw new Error('The model is down');
      const answer = (text: string) =>
        streamOf([
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: text },
          { type: 'text-end', id: 'text-1' },
          { type: 'finish', finishReason: 'stop', usage: USAGE },
        ]);
      if (options.responseFormat?.type === 'json') return answer(JSON.stringify({ location: 'Billing > Invoices' }));
      if (options.prompt.at(-1)?.role === 'tool') return answer(REPLY);
      return streamOf([
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'lookupInvoice',
          input: JSON.stringify({ month: 'May' }),
        },
        { type: 'finish', finishReason: 'tool-calls', usage: USAGE },
      ]);
    },
  });
}

const lookupInvoice = createTool({
  id: 'lookupInvoice',
  description: 'Finds an invoice',
  inputSchema: z.object({ month: z.string() }),
  execute: async ({ month }) => ({ month, location: 'Billing > Invoices' }),
});

function invoiceAgent(
  id: string,
  { name, description, instructions }: { name: string; description?: string; instructions: string },
  storage: InMemoryStore,
  prompts?: unknown[],
  observe?: 'turn' | 'mid-run',
) {
  return new Agent({
    id,
    name,
    description,
    instructions,
    model: invoiceModel(prompts),
    tools: { lookupInvoice },
    // Like hosted Platform Memory, Observational Memory saves each turn whatever the caller's
    // `lastMessages`.
    memory: new Memory({
      storage,
      ...(observe && { options: { observationalMemory: { model: invoiceModel() as never } } }),
    }),
    // Observing partway through a run seals the reply so far and starts a new message after it.
    ...(observe === 'mid-run' && {
      inputProcessors: [
        {
          id: 'observe-mid-run',
          processInputStep: ({ stepNumber, messageList, rotateResponseMessageId }: ProcessInputStepArgs) => {
            if (stepNumber === 1) rotateResponseMessageId?.();
            return messageList;
          },
        },
      ],
    }),
  });
}

/**
 * A stand-in for Mastra Platform's `/v1/server/projects/:projectId` API. Agent runs, agent details,
 * and thread reads are served by Mastra's own route handlers, as the Managed Agents runtime does;
 * agent create/update/delete and the Platform's auth and end-user rules are reproduced around them.
 */
async function startPlatform() {
  const storage = new InMemoryStore();
  const mastra = new Mastra({ logger: false, storage });
  const prompts: unknown[] = [];
  const created: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const runs: Record<string, unknown>[] = [];
  const prefix = `/v1/server/projects/${PROJECT_ID}`;
  const app = new Hono();

  app.use('/v1/server/projects/:projectId/*', async (c, next) => {
    if (c.req.header('authorization') !== `Bearer ${ACCESS_TOKEN}`) return c.json({ error: 'Unauthorized' }, 401);
    if (c.req.param('projectId') !== PROJECT_ID) return c.json({ error: 'Project not found' }, 404);
    return next();
  });
  // A project access token carries no user, so a run must name the end user it acts for.
  const requireEndUser = async (c: Context, next: Next) => {
    const body = (await c.req.raw.clone().json()) as Record<string, unknown>;
    runs.push(body);
    if (typeof body.resourceId !== 'string') return c.json({ error: 'resourceId is required' }, 400);
    return next();
  };
  app.post(`${prefix}/agents/:agentId/:run{stream|generate}`, requireEndUser);
  app.post(`${prefix}/agents/:agentId/tools/:toolId/execute`, requireEndUser);
  const setup: { memoryInstanceId?: string; observe?: 'turn' | 'mid-run'; gatewayPaging?: boolean } = {};
  // For a Gateway-backed agent, Mastra's messages route pages without saying whether more follow:
  // it answers `{ messages, uiMessages }` only.
  app.use(`${prefix}/memory/threads/:threadId/messages`, async (c, next) => {
    await next();
    if (!setup.gatewayPaging || !c.res.ok) return;
    const { messages, uiMessages } = (await c.res.json()) as Record<string, unknown>;
    c.res = c.json({ messages, uiMessages });
  });
  app.get(`${prefix}/agents/setup`, c =>
    c.json({ status: 'ready', ...(setup.memoryInstanceId && { memoryInstanceId: setup.memoryInstanceId }) }),
  );
  app.post(`${prefix}/agents`, async c => {
    const body = await c.req.json();
    created.push(body);
    const id = `agent_${created.length}`;
    mastra.addAgent(invoiceAgent(id, body, storage, prompts, setup.observe), id);
    return c.json({ id, name: body.name, instructions: body.instructions }, 201);
  });
  app.patch(`${prefix}/agents/:agentId`, async c => {
    const body = await c.req.json();
    updated.push(body);
    return c.json({ id: c.req.param('agentId'), name: body.name ?? 'Support' });
  });
  // Only the thread's owner reads its sandbox; it is absent until the agent has run a command.
  const threadSandboxes = new Map<string, { id: string; environmentId: string; status: string; createdAt: string }>();
  app.get(`${prefix}/agents/:agentId/threads/:threadId/sandbox`, c => {
    const { agentId, threadId } = c.req.param();
    const resourceId = c.req.query('resourceId');
    if (resourceId === 'reader') return c.json({ error: "Only the thread's owner can open its sandbox" }, 403);
    return c.json({ sandbox: threadSandboxes.get(`${agentId}/${resourceId}/${threadId}`) ?? null });
  });
  app.delete(`${prefix}/agents/:agentId`, c => {
    if (!mastra.removeAgent(c.req.param('agentId'))) return c.json({ error: 'agent_not_found' }, 404);
    return c.body(null, 204);
  });
  // The Platform serves stored skills under `/agents/stored/skills`, forwarding to Mastra's own
  // stored-skills routes — reproduce the forwarding around the real handlers.
  const forwardSkills = (c: Context) => {
    const url = new URL(c.req.url);
    url.pathname = url.pathname.replace(`${prefix}/agents/stored/skills`, `${prefix}/stored/skills`);
    return app.fetch(new Request(url, c.req.raw));
  };
  app.all(`${prefix}/agents/stored/skills`, forwardSkills);
  app.all(`${prefix}/agents/stored/skills/:skillId`, forwardSkills);
  await new MastraServer({ app, mastra, prefix }).init();

  const server = await new Promise<ServerType>(resolve => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    storage,
    setup,
    threadSandboxes,
    prompts,
    created,
    updated,
    runs,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

let platformApi: Awaited<ReturnType<typeof startPlatform>>;
const originalEnv = { ...process.env };

beforeAll(async () => {
  platformApi = await startPlatform();
});
afterAll(() => platformApi.close());
afterEach(() => {
  process.env = { ...originalEnv };
});

function platform(fetchImpl?: typeof fetch) {
  return new MastraPlatform({
    accessToken: ACCESS_TOKEN,
    projectId: PROJECT_ID,
    apiUrl: platformApi.apiUrl,
    ...(fetchImpl && { fetch: fetchImpl }),
  });
}

/** What a run's output says, without the ids and timestamps that differ between runs. */
async function shape(output: Awaited<ReturnType<Agent['generate']>>) {
  return {
    text: output.text,
    finishReason: output.finishReason,
    usage: { inputTokens: output.usage.inputTokens, outputTokens: output.usage.outputTokens },
    steps: output.steps.map(step => ({ text: step.text, finishReason: step.finishReason })),
    toolCalls: output.toolCalls.map(call => ({ toolName: call.payload.toolName, args: call.payload.args })),
    toolResults: output.toolResults.map(result => result.payload.result),
    messages: output.response.messages?.map(message => ({
      role: message.role,
      content: Array.isArray(message.content) ? message.content.map(part => part.type) : message.content,
    })),
  };
}

describe('MastraPlatform managed agents', () => {
  it('creates an agent that answers with its instructions, using only the project access token', async () => {
    const agent = await platform().createAgent({
      name: 'Support',
      instructions: 'You answer billing questions for Acme.',
      model: 'openai/gpt-5-mini',
    });

    const output = await agent.stream('Where is my invoice?', { memory: { thread: 'thread-1', resource: 'user-1' } });

    expect(await output.text).toBe(REPLY);
    // Platform agents only run Gateway models, sent as `{ provider: 'mastra', name }`.
    expect(platformApi.created.at(-1)).toMatchObject({ model: { provider: 'mastra', name: 'openai/gpt-5-mini' } });
    expect(JSON.stringify(platformApi.prompts.at(-1))).toContain('You answer billing questions for Acme.');
    expect(JSON.stringify(platformApi.prompts.at(-1))).toContain('Where is my invoice?');
  });

  it('hydrates a conversation and observes a background reply without cancelling it on disconnect', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer questions.' });
    const threadId = 'thread-subscription';
    const resourceId = 'user-subscription';
    await agent.generate('Where is my invoice?', { memory: { thread: threadId, resource: resourceId } });

    const subscription = await agent.conversation.subscribeToThread({ threadId, resourceId, withInitialHistory: true });
    const history: string[] = [];
    const replies: string[] = [];
    const outcomes: string[] = [];
    const processing = subscription.processDataStream({
      reconnect: false,
      onChunk: chunk => {
        if (chunk.type === 'thread-history') history.push(JSON.stringify(chunk.payload.messages));
        if (chunk.type === 'text-delta') replies.push(chunk.payload.text);
        if (chunk.type === 'thread-run-status') outcomes.push(chunk.payload.status);
      },
    });
    try {
      await vi.waitFor(() => expect(history.join('')).toContain(REPLY));
      await agent.conversation.sendMessage({ threadId, resourceId, message: 'Find my invoice again.' });
      await vi.waitFor(() => expect(outcomes).toContain('success'), { timeout: 10_000 });
      expect(replies.join('')).toContain(REPLY);
    } finally {
      subscription.unsubscribe();
      await processing;
    }

    const { messages } = await agent.listMessages(threadId, { resourceId });
    expect(JSON.stringify(messages)).toContain('Find my invoice again.');
    expect(JSON.stringify(messages)).toContain(REPLY);
    expect(await agent.conversation.abortThread({ threadId, resourceId })).toMatchObject({ aborted: false });
  });

  it('returns the same output a local run of the agent returns', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    const local = invoiceAgent(
      'local',
      { name: 'Support', instructions: 'Answer billing questions.' },
      new InMemoryStore(),
    );
    const memory = { thread: 'thread-same', resource: 'user-same' };

    const remote = await agent.stream('Where is my invoice?', { memory });
    const chunkTypes: string[] = [];
    for await (const chunk of remote.fullStream) chunkTypes.push(chunk.type);

    expect(chunkTypes).toEqual(expect.arrayContaining(['tool-call', 'tool-result', 'text-delta', 'finish']));
    expect(await shape(await remote.getFullOutput())).toEqual(
      // The mock models only stream, as the Platform's runtime does.
      await shape(await (await local.stream('Where is my invoice?', { memory })).getFullOutput()),
    );
  });

  it("saves the conversation to the end user's thread so it can be read back", async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    await agent.generate('Where is my invoice?', { memory: { thread: 'thread-2', resource: 'user-2' } });

    const { threads } = await agent.listThreads({ resourceId: 'user-2' });
    expect(threads.map(thread => thread.id)).toEqual(['thread-2']);
    const { messages } = await agent.listMessages('thread-2', { resourceId: 'user-2' });
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(messages)).toContain(REPLY);
  });

  it('finds the sandbox the agent works in for a thread, without starting one', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    expect(await agent.getThreadSandbox('thread 9', { resourceId: 'user-9' })).toBeNull();

    const sandbox = { id: 'sbx_1', environmentId: 'env_1', status: 'ready', createdAt: '2026-12-17T00:00:00.000Z' };
    platformApi.threadSandboxes.set(`${agent.id}/user-9/thread 9`, sandbox);
    expect(await agent.getThreadSandbox('thread 9', { resourceId: 'user-9' })).toEqual(sandbox);
    expect(await agent.getThreadSandbox('thread 9', { resourceId: 'user-8' })).toBeNull();
    await expect(agent.getThreadSandbox('thread 9', { resourceId: 'reader' })).rejects.toThrow(/owner/);
    await expect(
      agent.getThreadSandbox('thread 9', { resourceId: 'user-9' }, { signal: AbortSignal.abort() }),
    ).rejects.toThrow(/abort/i);
  });

  it('cancels agent, thread and message reads through their signal', async () => {
    const created = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    await created.generate('Where is my invoice?', { memory: { thread: 'thread-3', resource: 'user-3' } });
    const agent = await platform().getAgent(created.id);
    const live = new AbortController().signal;
    expect((await agent.listThreads({ resourceId: 'user-3' }, { signal: live })).threads).toHaveLength(1);
    expect((await agent.listMessages('thread-3', { resourceId: 'user-3' }, { signal: live })).messages).toHaveLength(2);

    const aborted = AbortSignal.abort();
    await expect(platform().getAgent(created.id, { signal: aborted })).rejects.toThrow(/abort/i);
    await expect(agent.listThreads({ resourceId: 'user-3' }, { signal: aborted })).rejects.toThrow(/abort/i);
    await expect(agent.listMessages('thread-3', { resourceId: 'user-3' }, { signal: aborted })).rejects.toThrow(
      /abort/i,
    );
  });

  it("reads the agent's memory configuration and observational memory, and says when it doesn't observe", async () => {
    platformApi.setup.observe = 'turn';
    const observing = await platform()
      .createAgent({ name: 'Observer', instructions: 'Answer billing questions.' })
      .finally(() => delete platformApi.setup.observe);
    await observing.generate('Where is my invoice?', { memory: { thread: 'thread-om', resource: 'user-om' } });

    const { config } = await observing.readMemoryConfig();
    expect(config?.observationalMemory).toMatchObject({ enabled: true });
    const { record } = await observing.readObservationalMemory({ resourceId: 'user-om', threadId: 'thread-om' });
    expect(record).toMatchObject({ resourceId: 'user-om', threadId: 'thread-om', scope: 'thread' });
    // Another end user's thread has no record for this one to read.
    await expect(
      observing.readObservationalMemory({ resourceId: 'user-else', threadId: 'thread-om' }),
    ).rejects.toThrow();

    const plain = await platform().createAgent({ name: 'Plain', instructions: 'Answer billing questions.' });
    expect((await plain.readMemoryConfig()).config?.observationalMemory).toMatchObject({ enabled: false });
    await expect(plain.readObservationalMemory({ resourceId: 'user-om', threadId: 'thread-om' })).rejects.toThrow(
      /not enabled/,
    );
  });

  it("reports the Memory instance the project's agents use, once the Platform has one", async () => {
    await expect(platform().getAgentMemoryInstanceId()).resolves.toBeUndefined();
    platformApi.setup.memoryInstanceId = 'mem_managed-agents_1';
    try {
      await expect(platform().getAgentMemoryInstanceId()).resolves.toBe('mem_managed-agents_1');
    } finally {
      delete platformApi.setup.memoryInstanceId;
    }
  });

  it('generates a reply for an end user named without memory', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });

    const output = await agent.generate('Where is my invoice?', { resourceId: 'user-3' });

    expect(output.text).toBe(REPLY);
  });

  it('returns structured output as a typed object', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });

    const output = await agent.generate('Where is my invoice?', {
      resourceId: 'user-4',
      structuredOutput: { schema: z.object({ location: z.string() }) },
    });

    expect(output.object).toEqual({ location: 'Billing > Invoices' });
  });

  it('streams structured output that can be read before the stream is drained', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });

    const output = await agent.stream('Where is my invoice?', {
      resourceId: 'user-4',
      structuredOutput: { schema: z.object({ location: z.string() }) },
    });

    expect(await output.object).toEqual({ location: 'Billing > Invoices' });
  });

  it('reports the Platform error when a run names no end user', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });

    await expect(agent.generate('Where is my invoice?')).rejects.toThrow(/400.*resourceId is required/);
  });

  it('rejects with the error of a run that fails on the Platform', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });

    await expect(agent.generate('Fail please', { resourceId: 'user-5' })).rejects.toThrow('The model is down');
  });

  it('calls onError with the error of a run that fails on the Platform', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    const errors: unknown[] = [];

    await expect(
      agent.generate('Fail please', { resourceId: 'user-5', onError: ({ error }) => void errors.push(error) }),
    ).rejects.toThrow('The model is down');

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect((errors[0] as Error).message).toContain('The model is down');
  });

  it('fails the run when onError itself throws, instead of hanging', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });

    await expect(
      agent.generate('Where is my invoice?', {
        resourceId: 'user-5',
        onChunk: () => {
          throw new Error('Chunk handler broke');
        },
        onError: async () => {
          throw new Error('Error handler broke too');
        },
      }),
    ).rejects.toThrow('Chunk handler broke');
  }, 10_000);

  it("rejects with the run's error, not onError's, when onError throws on a failed run", async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    const logged: unknown[][] = [];
    agent.__setLogger({ ...noopLogger, error: (...args: unknown[]) => void logged.push(args) } as IMastraLogger);

    await expect(
      agent.generate('Fail please', {
        resourceId: 'user-5',
        onError: () => {
          throw new Error('Error handler broke');
        },
      }),
    ).rejects.toThrow('The model is down');
    // The run's failure goes to the agent's logger, as with a local agent, not to the console.
    expect(logged.map(([message]) => message)).toEqual(
      expect.arrayContaining(['onError callback failed', 'Error consuming stream']),
    );
  });

  it('refuses requireToolApproval instead of running tools unapproved', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    const runsBefore = platformApi.runs.length;

    await expect(
      agent.stream('Where is my invoice?', { resourceId: 'user-5', requireToolApproval: true }),
    ).rejects.toThrow(/can't require tool approval/);
    expect(platformApi.runs.length).toBe(runsBefore);
  });

  it('never sends local run state in the request context', async () => {
    const agent = await platform().createAgent({ name: 'Support', instructions: 'Answer billing questions.' });
    const requestContext = new RequestContext<Record<string, unknown>>();
    requestContext.set('plan', 'enterprise');
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'user-6');
    requestContext.set('mastra__versions', { agents: {} });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    requestContext.set('liveObject', cyclic);

    await agent.generate('Where is my invoice?', { requestContext });

    expect(platformApi.runs.at(-1)).toMatchObject({ resourceId: 'user-6', requestContext: { plan: 'enterprise' } });
    expect(Object.keys(platformApi.runs.at(-1)!.requestContext as object)).toEqual(['plan']);
  });

  it("keeps the signed-in user's identity, roles and permissions out of runs and tool calls", async () => {
    const agent = await platform().createAgent({ name: 'Billing', instructions: 'Answer billing questions.' });
    const signedIn = () => {
      const context = new RequestContext<Record<string, unknown>>();
      context.set(MASTRA_RESOURCE_ID_KEY, 'user-12');
      context.set('plan', 'enterprise');
      // What the server auth middleware writes: namespaced keys plus unprefixed aliases.
      for (const [key, value] of Object.entries({
        user: { id: 'u_1', email: 'ada@example.com' },
        userRoles: ['admin'],
        userPermissions: ['*'],
      })) {
        context.set(`mastra__${key}`, value);
        context.set(key, value);
      }
      return context;
    };

    await agent.generate('Where is my invoice?', { requestContext: signedIn() });
    expect(platformApi.runs.at(-1)!.requestContext).toEqual({ plan: 'enterprise' });

    const { lookupInvoice } = await agent.listTools();
    await lookupInvoice!.execute!({ month: 'June' }, { requestContext: signedIn() } as never);
    expect(platformApi.runs.at(-1)!.requestContext).toEqual({ plan: 'enterprise' });

    // An app's own `user` key, with no auth middleware behind it, is caller data and still travels.
    const own = new RequestContext<Record<string, unknown>>();
    own.set('user', { tier: 'gold' });
    await agent.generate('Where is my invoice?', { resourceId: 'user-12', requestContext: own });
    expect(platformApi.runs.at(-1)!.requestContext).toEqual({ user: { tier: 'gold' } });
  });

  it('reads, lists, updates, and deletes agents', async () => {
    const client = platform();
    const agent = await client.createAgent({ name: 'Triage', instructions: 'Route incoming tickets.' });

    const fetched = await client.getAgent(agent.id);
    expect(fetched).toBeInstanceOf(Agent);
    expect(fetched.name).toBe('Triage');
    expect(await fetched.getInstructions()).toBe('Route incoming tickets.');
    expect((await fetched.details()).instructions).toBe('Route incoming tickets.');
    expect(Object.keys(await client.listAgents())).toContain(agent.id);

    expect(await agent.update({ name: 'Ticket triage', model: 'anthropic/claude-sonnet-4-5' })).toMatchObject({
      id: agent.id,
      name: 'Ticket triage',
    });
    expect(platformApi.updated.at(-1)).toEqual({
      name: 'Ticket triage',
      model: { provider: 'mastra', name: 'anthropic/claude-sonnet-4-5' },
    });
    expect(agent.name).toBe('Ticket triage');

    await agent.update({ description: 'Routes support tickets' });
    expect(agent.getDescription()).toBe('Routes support tickets');

    await agent.delete();
    expect(Object.keys(await client.listAgents())).not.toContain(agent.id);
    await expect(agent.delete()).rejects.toThrow(/404/);
    await expect(client.getAgent(agent.id)).rejects.toThrow(/404/);
  });

  it('deletes an agent by id without reading it first', async () => {
    const client = platform();
    const agent = await client.createAgent({ name: 'Ephemeral', instructions: 'Short-lived.' });

    await client.deleteAgent(agent.id);

    expect(Object.keys(await client.listAgents())).not.toContain(agent.id);
    await expect(client.getAgent(agent.id)).rejects.toThrow(/404/);
    await expect(client.deleteAgent(agent.id)).rejects.toThrow(/404/);
  });

  it("reads the signal requests and activity an agent's thread carries", async () => {
    const agent = await platform().createAgent({ name: 'Signals', instructions: 'Coordinate the fleet.' });
    const memory = { thread: 'thread-signals', resource: 'user-signals' };
    await agent.generate('Where is my invoice?', { memory });

    // What the Managed Agents runtime writes for signals: a received request, a request this
    // agent sent, and the answer that came back for it.
    const at = (offset: number) => new Date(Date.now() + offset);
    await platformApi.storage.stores.memory!.saveMessages({
      messages: [
        {
          id: 'sig-1',
          threadId: memory.thread,
          resourceId: memory.resource,
          role: 'signal',
          createdAt: at(1000),
          content: {
            format: 2,
            parts: [],
            metadata: { signal: { attributes: { requestId: 'r1', fromAgentId: 'planner', fromThreadId: 'p-1' } } },
          },
        },
        {
          id: 'sig-2',
          threadId: memory.thread,
          resourceId: memory.resource,
          role: 'assistant',
          createdAt: at(2000),
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: { state: 'result', toolName: 'agent_signal_send', result: { requestId: 'mine' } },
              },
            ],
          },
        },
        {
          id: 'sig-3',
          threadId: memory.thread,
          resourceId: memory.resource,
          role: 'signal',
          createdAt: at(3000),
          content: {
            format: 2,
            parts: [],
            metadata: { signal: { attributes: { inReplyTo: 'mine', fromAgentId: 'qa', fromThreadId: 'q-1' } } },
          },
        },
      ] as never[],
    });

    const requests = await agent.listOpenRequests(memory.thread, { resourceId: memory.resource });
    expect(requests.open).toEqual([{ id: 'r1', agentId: 'planner', threadId: 'p-1' }]);
    expect(requests.due).toEqual([{ id: 'r1', agentId: 'planner', threadId: 'p-1' }]);

    const activity = await agent.listSignalActivity(memory.thread, { resourceId: memory.resource });
    expect(activity).toEqual([
      { kind: 'received', fromAgentId: 'planner', fromThreadId: 'p-1', requestId: 'r1' },
      { kind: 'sent', requestId: 'mine' },
      { kind: 'received', fromAgentId: 'qa', fromThreadId: 'q-1', inReplyTo: 'mine' },
    ]);

    // A thread that was never written is a 404 from the messages route, surfaced as-is.
    await expect(agent.listOpenRequests('thread-never-written', { resourceId: memory.resource })).rejects.toThrow(
      /404/,
    );
  });

  it.each([
    ['', false],
    [' when pages say nothing of what follows', true],
  ])(
    'reads a whole long thread in order, so a reply pages away from its request still closes it%s',
    async (_, gatewayPaging) => {
      const agent = await platform().createAgent({ name: 'Long thread', instructions: 'Answer requests.' });
      const memory = { thread: `thread-long-${gatewayPaging}`, resource: 'user-long' };
      await agent.generate('Start.', { memory });
      const at = (offset: number) => new Date(Date.now() + 1000 + offset * 10);
      const message = (id: string, offset: number, role: string, content: object) => ({
        id,
        threadId: memory.thread,
        resourceId: memory.resource,
        role,
        createdAt: at(offset),
        content: { format: 2, parts: [], ...content },
      });
      await platformApi.storage.stores.memory!.saveMessages({
        messages: [
          message('req', 0, 'signal', {
            metadata: { signal: { attributes: { requestId: 'r1', fromAgentId: 'planner', fromThreadId: 'p-1' } } },
          }),
          ...Array.from({ length: 150 }, (_, i) =>
            message(`filler-${i}`, i + 1, 'assistant', { parts: [{ type: 'text', text: `Working, step ${i}.` }] }),
          ),
          message('reply', 151, 'assistant', {
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: { state: 'result', toolName: 'agent_signal_send', result: { inReplyTo: 'r1' } },
              },
            ],
          }),
        ] as never[],
      });

      platformApi.setup.gatewayPaging = gatewayPaging;
      try {
        const requests = await agent.listOpenRequests(memory.thread, { resourceId: memory.resource });
        expect(requests).toEqual({ open: [], due: [] });
        const activity = await agent.listSignalActivity(memory.thread, { resourceId: memory.resource });
        expect(activity).toEqual([
          { kind: 'received', fromAgentId: 'planner', fromThreadId: 'p-1', requestId: 'r1' },
          { kind: 'sent', inReplyTo: 'r1' },
        ]);
      } finally {
        platformApi.setup.gatewayPaging = false;
      }
    },
  );
});

describe('agent schedules', () => {
  it('creates, lists, pauses, resumes, and deletes an agent schedule', async () => {
    const client = platform();
    const agent = await client.createAgent({ name: 'Reporter', instructions: 'Write the weekly report.' });

    const created = await client.schedules.create({
      agentId: agent.id,
      cron: '0 9 * * 1',
      prompt: 'Summarize last week.',
      name: 'weekly-report',
    });
    expect(created.status).toBe('active');
    expect(created.agentId).toBe(agent.id);

    expect((await client.schedules.list({ agentId: agent.id })).map(s => s.id)).toEqual([created.id]);
    expect(await client.schedules.list({ agentId: 'someone-else' })).toEqual([]);
    expect(await client.schedules.get(created.id)).toMatchObject({ name: 'weekly-report' });

    expect((await client.schedules.pause(created.id)).status).toBe('paused');
    expect((await client.schedules.resume(created.id)).status).toBe('active');
    expect(await client.schedules.listTriggers(created.id)).toEqual([]);

    await client.schedules.delete(created.id);
    expect(await client.schedules.list({ agentId: agent.id })).toEqual([]);
    await expect(client.schedules.get(created.id)).rejects.toThrow(/404/);
  });

  it('refuses a schedule for an agent that does not exist', async () => {
    await expect(
      platform().schedules.create({ agentId: 'nobody', cron: '* * * * *', prompt: 'wake up' }),
    ).rejects.toThrow(/404/);
  });
});

describe('stored skills', () => {
  it('creates, lists, updates, and deletes a stored skill', async () => {
    const client = platform();
    const skill = await client.skills.create({
      name: 'Release notes',
      description: 'How this team writes release notes.',
      instructions: '# Release notes\nLead with the user-facing change.',
    });
    expect(skill.name).toBe('Release notes');

    const page = await client.skills.list();
    expect(page.skills.map(s => s.id)).toContain(skill.id);
    expect(page.hasMore).toBe(false);

    // The list route's only visibility filter is `public`. This fixture has no author identity,
    // and an authorless create is forced public regardless of the requested visibility
    // (private skills belong to an author), so both skills list under the filter.
    const privateSkill = await client.skills.create({
      id: 'private-notes',
      name: 'Private notes',
      description: 'Not for the library.',
      instructions: '# Private',
      visibility: 'private',
    });
    expect(privateSkill.visibility).toBe('public');
    const publicOnly = (await client.skills.list({ visibility: 'public' })).skills.map(s => s.id);
    expect(publicOnly).toEqual(expect.arrayContaining([skill.id, privateSkill.id]));
    await client.skills.delete(privateSkill.id);

    const updated = await client.skills.update(skill.id, { instructions: '# Release notes\nName the agent too.' });
    expect(updated.instructions).toBe('# Release notes\nName the agent too.');

    await client.skills.delete(skill.id);
    expect((await client.skills.list()).skills.map(s => s.id)).not.toContain(skill.id);
    await expect(client.skills.update(skill.id, { description: 'gone' })).rejects.toThrow(/404/);
    await expect(client.skills.delete(skill.id)).rejects.toThrow(/404/);
  });
});

describe("updating an agent's tools", () => {
  const isDetailsRead = (input: RequestInfo | URL, init?: RequestInit) =>
    (init?.method ?? 'GET') === 'GET' && /\/agents\/agent_\d+$/.test(String(input));

  it('reports a published update whose tool reload failed, and reloads the tools alone on retry', async () => {
    let failDetails = false;
    const client = platform(async (input, init) => {
      if (failDetails && isDetailsRead(input, init)) return new Response('busy', { status: 503 });
      return fetch(input, init);
    });
    const agent = await client.createAgent({ name: 'Triage', instructions: 'Route incoming tickets.' });
    agent.__setTools({});

    failDetails = true;
    const error = await agent.update({ name: 'Ticket triage', builtinTools: ['web_search'] }).catch(e => e);
    expect(error).toBeInstanceOf(MastraPlatformError);
    expect(error.message).toMatch(/^Updated agent agent_\d+, but couldn't reload its tools: .*refreshTools\(\)/);
    expect(error.body).toMatchObject({ id: agent.id, name: 'Ticket triage' });
    expect(agent.name).toBe('Ticket triage');
    expect(Object.keys(await agent.listTools())).toEqual([]);

    failDetails = false;
    const patches = platformApi.updated.length;
    await agent.refreshTools();
    expect(platformApi.updated.length).toBe(patches);
    expect(Object.keys(await agent.listTools())).toEqual(['lookupInvoice']);
  });

  it('keeps the tools of the latest refresh when an earlier one answers last', async () => {
    const held: Array<() => void> = [];
    let hold = false;
    const client = platform(async (input, init) => {
      if (hold && isDetailsRead(input, init)) {
        const response = await fetch(input, init);
        const body = (await response.json()) as { tools?: Record<string, unknown> };
        const tools = held.length === 0 ? { stale: body.tools!.lookupInvoice } : body.tools;
        const gate = new Promise<void>(resolve => held.push(resolve));
        await gate;
        return Response.json({ ...body, tools });
      }
      return fetch(input, init);
    });
    const agent = await client.createAgent({ name: 'Triage', instructions: 'Route incoming tickets.' });

    hold = true;
    const older = agent.refreshTools();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const newer = agent.refreshTools();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[1]!();
    await newer;
    held[0]!();
    await older;
    expect(Object.keys(await agent.listTools())).toEqual(['lookupInvoice']);
  });
});

describe('PlatformAgent as a Mastra agent', () => {
  it('runs when registered in Mastra', async () => {
    const billing = await platform().createAgent({ name: 'Billing', instructions: 'Answer billing questions.' });
    const mastra = new Mastra({ logger: false, agents: { billing } });

    const output = await mastra.getAgent('billing').generate('Where is my invoice?', { resourceId: 'user-7' });

    expect(output.text).toBe(REPLY);
  });

  it("checks the caller's agents:execute permission before running on the Platform", async () => {
    const billing = await platform().createAgent({ name: 'Billing', instructions: 'Answer billing questions.' });
    const checked: unknown[] = [];
    const fga: IFGAProvider = {
      async check() {
        return false;
      },
      async require(user, { resource, permission }) {
        checked.push({ user: user.id, resource, permission });
        if (user.id !== 'owner') throw new FGADeniedError(user, resource, permission);
      },
      async filterAccessible(_user, resources) {
        return resources;
      },
    };
    const mastra = new Mastra({ logger: false, agents: { billing }, server: { fga } });
    const runsBefore = platformApi.runs.length;
    const as = (id: string) => new RequestContext([['user', { id }]]);

    const denied = mastra.getAgent('billing').stream('Where is my invoice?', {
      resourceId: 'user-8',
      requestContext: as('stranger'),
    });

    await expect(denied).rejects.toBeInstanceOf(FGADeniedError);
    expect(platformApi.runs.length).toBe(runsBefore);
    expect(checked).toEqual([
      { user: 'stranger', resource: { type: 'agent', id: billing.id }, permission: 'agents:execute' },
    ]);

    const allowed = await mastra
      .getAgent('billing')
      .generate('Where is my invoice?', { resourceId: 'user-8', requestContext: as('owner') });
    expect(allowed.text).toBe(REPLY);
  });

  it('answers as a sub-agent of a local supervisor', async () => {
    const billing = await platform().createAgent({
      name: 'Billing',
      description: 'Answers billing questions',
      instructions: 'Answer billing questions.',
    });
    const supervisorPrompts: unknown[] = [];
    const supervisor = new Agent({
      id: 'supervisor',
      name: 'Supervisor',
      instructions: 'Delegate billing questions.',
      agents: { billing },
      memory: new Memory({ storage: new InMemoryStore() }),
      model: new MockLanguageModelV2({
        doStream: async options => {
          supervisorPrompts.push(options);
          if (options.prompt.at(-1)?.role === 'tool') {
            return streamOf([
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'Billing says the invoice is under Billing.' },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage: USAGE },
            ]);
          }
          return streamOf([
            {
              type: 'tool-call',
              toolCallId: 'delegate-1',
              toolName: 'agent-billing',
              input: JSON.stringify({ prompt: 'Where is my invoice?' }),
            },
            { type: 'finish', finishReason: 'tool-calls', usage: USAGE },
          ]);
        },
      }),
    });

    const stream = await supervisor.stream('Where is my invoice?', {
      memory: { thread: 'supervised', resource: 'user-8' },
    });
    const output = await stream.getFullOutput();

    expect(output.text).toBe('Billing says the invoice is under Billing.');
    expect(output.toolResults[0]?.payload.result).toMatchObject({ text: REPLY });
    // Like any Mastra sub-agent, it runs for its own resource under the supervisor's end user.
    expect(platformApi.runs.at(-1)).toMatchObject({ resourceId: 'user-8-billing' });
    // The supervisor's model saw the managed agent described by its Platform description.
    expect(JSON.stringify(supervisorPrompts[0])).toContain('Answers billing questions');
  });

  it("returns the project's agent memory once the Platform has it ready", async () => {
    const billing = await platform().createAgent({ name: 'Billing', instructions: 'Answer billing questions.' });

    expect(billing.hasOwnMemory()).toBe(true);
    await expect(billing.getMemory()).resolves.toBeUndefined();

    platformApi.setup.memoryInstanceId = 'mem_managed-agents_1';
    try {
      const memory = await billing.getMemory();
      expect(memory).toBeInstanceOf(PlatformMemory);
      expect((memory as PlatformMemory).client.instanceId).toBe('mem_managed-agents_1');
    } finally {
      delete platformApi.setup.memoryInstanceId;
    }
  });

  // The Platform saves the delegated run, then the supervisor saves the transcript again to the
  // sub-agent's memory, which for a managed agent is the same Platform Memory.
  it.each([
    ['turn', ['user', 'assistant']],
    // The lookup, then the reply in the message started after observing.
    ['mid-run', ['user', 'assistant', 'assistant']],
  ] as const)(
    "keeps one copy of a sub-agent's conversation in the memory the Platform saved it to (observed %s)",
    async (observe, roles) => {
      platformApi.setup.observe = observe;
      const { id } = await platform()
        .createAgent({ name: 'Billing', instructions: 'Answer billing questions.' })
        .finally(() => delete platformApi.setup.observe);
      const memory = new Memory({ storage: platformApi.storage });
      const client = new MastraClient({
        baseUrl: platformApi.apiUrl,
        apiPrefix: `/v1/server/projects/${PROJECT_ID}`,
        headers: { authorization: `Bearer ${ACCESS_TOKEN}` },
      });
      // The memory the Platform saves the agent's conversations to.
      const billing = new PlatformAgent(client, {
        id,
        name: 'Billing',
        description: 'Answers billing questions',
        memory: async () => memory,
      });
      const supervisor = new Agent({
        id: 'supervisor',
        name: 'Supervisor',
        instructions: 'Delegate billing questions.',
        agents: { billing },
        memory: new Memory({ storage: new InMemoryStore() }),
        model: new MockLanguageModelV2({
          doStream: async options =>
            options.prompt.at(-1)?.role === 'tool'
              ? streamOf([
                  { type: 'text-start', id: 'text-1' },
                  { type: 'text-delta', id: 'text-1', delta: 'It is under Billing.' },
                  { type: 'text-end', id: 'text-1' },
                  { type: 'finish', finishReason: 'stop', usage: USAGE },
                ])
              : streamOf([
                  {
                    type: 'tool-call',
                    toolCallId: 'delegate-1',
                    toolName: 'agent-billing',
                    input: JSON.stringify({ prompt: 'Where is my invoice?' }),
                  },
                  { type: 'finish', finishReason: 'tool-calls', usage: USAGE },
                ]),
        }),
      });

      const stream = await supervisor.stream('Where is my invoice?', {
        memory: { thread: 'supervised-2', resource: 'user-12' },
      });
      const output = await stream.getFullOutput();
      const { subAgentThreadId } = output.toolResults[0]!.payload.result as { subAgentThreadId: string };
      const { messages } = await memory.recall({ threadId: subAgentThreadId });

      // The prompt, then the reply with its invoice lookup, each saved once.
      const parts = messages.flatMap(message => message.content.parts);
      expect(messages.map(message => message.role)).toEqual(roles);
      expect(parts.filter(part => part.type === 'tool-invocation')).toEqual([
        expect.objectContaining({
          toolInvocation: expect.objectContaining({
            state: 'result',
            result: { month: 'May', location: 'Billing > Invoices' },
          }),
        }),
      ]);
      expect(parts.filter(part => part.type === 'text' && part.text === REPLY)).toHaveLength(1);
    },
  );

  it('runs as a workflow step for the end user in the request context', async () => {
    const billing = await platform().createAgent({ name: 'Billing', instructions: 'Answer billing questions.' });
    const workflow = createWorkflow({
      id: 'answer-billing',
      inputSchema: z.object({ prompt: z.string() }),
      outputSchema: z.object({ text: z.string() }),
    })
      .then(createStep(billing))
      .commit();
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'user-9');

    const run = await workflow.createRun();
    const result = await run.start({ inputData: { prompt: 'Where is my invoice?' }, requestContext });

    expect(result).toMatchObject({ status: 'success', result: { text: REPLY } });
    expect(platformApi.runs.at(-1)).toMatchObject({ resourceId: 'user-9' });
  });

  it("reports the Platform's model and refuses to call it without a Gateway key", async () => {
    delete process.env.MASTRA_GATEWAY_API_KEY;
    const client = new MastraClient({ baseUrl: platformApi.apiUrl });
    const model = await new PlatformAgent(client, { id: 'a', name: 'A', model: 'openai/gpt-5-mini' }).getModel();

    expect([model.provider, model.modelId]).toEqual(['openai', 'gpt-5-mini']);
    await expect(model.doStream({ prompt: [] } as never)).rejects.toThrow(/MASTRA_GATEWAY_API_KEY/);
  });

  it('runs its model locally through the Mastra Gateway when a Gateway key is set', async () => {
    process.env.MASTRA_GATEWAY_API_KEY = 'msk_test';
    const client = new MastraClient({ baseUrl: platformApi.apiUrl });
    const model = await new PlatformAgent(client, { id: 'a', name: 'A', model: 'openai/gpt-5-mini' }).getModel();

    expect([model.provider, model.modelId, (model as { gatewayId?: string }).gatewayId]).toEqual([
      'openai',
      'gpt-5-mini',
      'mastra',
    ]);
  });

  it("lists the Platform agent's tools and runs them on the Platform for the end user", async () => {
    const billing = await platform().createAgent({ name: 'Billing', instructions: 'Answer billing questions.' });
    const tools = await billing.listTools();
    const lookup = tools.lookupInvoice!;
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'user-11');

    expect(lookup.description).toBe('Finds an invoice');
    const result = await lookup.execute!({ month: 'June' }, { requestContext } as never);

    expect(result).toEqual({ month: 'June', location: 'Billing > Invoices' });
    expect(platformApi.runs.at(-1)).toMatchObject({ data: { month: 'June' }, resourceId: 'user-11' });
    // Validated against the schema the Platform reported, before any request.
    const runs = platformApi.runs.length;
    await expect(lookup.execute!({ month: 6 } as never, { requestContext } as never)).resolves.toMatchObject({
      error: true,
    });
    expect(platformApi.runs).toHaveLength(runs);
  });
});

describe('MastraPlatform credentials', () => {
  it('reads the access token and API URL from the environment', async () => {
    delete process.env.MASTRA_PROJECT_ID;
    process.env.MASTRA_PLATFORM_ACCESS_TOKEN = ACCESS_TOKEN;
    process.env.MASTRA_PLATFORM_API_URL = platformApi.apiUrl;

    const client = new MastraPlatform();

    expect(client.projectId).toBe(PROJECT_ID);
    await expect(client.listAgents()).resolves.toBeTypeOf('object');
  });

  it('works in another project through getProject', async () => {
    const client = new MastraPlatform({
      accessToken: ACCESS_TOKEN,
      projectId: 'proj_other',
      apiUrl: platformApi.apiUrl,
    });
    await expect(client.listAgents()).rejects.toMatchObject({ status: 404 });

    const project = client.getProject(PROJECT_ID);
    expect(project.projectId).toBe(PROJECT_ID);
    const agent = await project.createAgent({ name: 'Elsewhere', instructions: 'Help with billing.' });
    expect(Object.keys(await project.listAgents())).toContain(agent.id);
    // The client it came from still works in its own project.
    expect(client.projectId).toBe('proj_other');
    await agent.delete();
  });

  it('names the created agent when reading it back fails', async () => {
    const project = new MastraProject({
      accessToken: ACCESS_TOKEN,
      projectId: PROJECT_ID,
      apiUrl: platformApi.apiUrl,
      // The Platform creates the agent, then fails the read that follows.
      fetch: async (input, init) =>
        (init?.method ?? 'GET') === 'GET' && String(input).includes('/agents/')
          ? new Response(JSON.stringify({ error: 'Service unavailable' }), { status: 503 })
          : fetch(input, init),
    });

    const error = await project.createAgent({ name: 'Half made', instructions: 'Help.' }).catch(e => e);

    expect(error).toBeInstanceOf(MastraPlatformError);
    expect(error.message).toMatch(/^Created agent \S+, but reading it back failed/);
    expect(error.status).toBe(503);
    expect(Object.keys(await project.listAgents())).toContain(error.body.id);
    await (await platform().getAgent(error.body.id)).delete();
  });

  it('works in one project on its own, without the organization client', async () => {
    const project = new MastraProject({ accessToken: ACCESS_TOKEN, projectId: PROJECT_ID, apiUrl: platformApi.apiUrl });
    const agent = await project.createAgent({ name: 'Standalone', instructions: 'Help with billing.' });
    expect(Object.keys(await project.listAgents())).toContain(agent.id);
    expect((await project.getAgent(agent.id)).name).toBe('Standalone');
    await agent.delete();
  });

  it('rejects a request made with a token the Platform does not accept', async () => {
    const client = new MastraPlatform({ accessToken: 'sk_wrong', projectId: PROJECT_ID, apiUrl: platformApi.apiUrl });

    await expect(client.listAgents()).rejects.toMatchObject({ status: 401 });
  });

  it('asks for a project only when a project method is used and the token does not name one', async () => {
    delete process.env.MASTRA_PROJECT_ID;
    const client = new MastraPlatform({ accessToken: 'sk_org_key' });
    expect(client.projects).toBeDefined();
    await expect(client.getAgent('agent-1')).rejects.toThrow('MastraPlatform: projectId is required');
    expect(client.getProject(PROJECT_ID).projectId).toBe(PROJECT_ID);
  });

  it('requires an access token', () => {
    delete process.env.MASTRA_PLATFORM_ACCESS_TOKEN;
    delete process.env.MASTRA_PLATFORM_SECRET_KEY;
    expect(() => new MastraPlatform()).toThrow('MastraPlatform: accessToken is required');
    expect(() => new MastraProject()).toThrow('MastraProject: accessToken is required');
  });

  it('names MastraProject, not a method it lacks, when it has no project', async () => {
    delete process.env.MASTRA_PROJECT_ID;
    const project = new MastraProject({ accessToken: 'sk_org_key' });
    await expect(async () => project.listAgents()).rejects.toThrow(
      /^MastraProject: projectId is required. Pass it or set MASTRA_PROJECT_ID$/,
    );
  });
});

describe('MastraPlatform organizations', () => {
  // A stand-in for the Platform's auth/orgs and projects routes, recording the org each request acts in.
  const orgsSeen: Array<string | undefined> = [];
  let server: ServerType;
  let apiUrl: string;

  beforeAll(async () => {
    const app = new Hono();
    app.get('/v1/auth/orgs', c => {
      if (c.req.header('authorization') !== `Bearer ${ACCESS_TOKEN}`) return c.json({ error: 'Unauthorized' }, 401);
      return c.json({
        organizations: [
          { id: 'org_1', name: 'First org', role: 'admin', isCurrent: true },
          { id: 'org_2', name: 'Second org', role: 'member', isCurrent: false },
        ],
      });
    });
    app.get('/v1/server/projects', c => {
      orgsSeen.push(c.req.header('x-organization-id'));
      return c.json({ projects: [] });
    });
    // The hosted MCP server: answers tools/list as an event stream, with who asked.
    app.post('/v1/mcp', async c => {
      const message = (await c.req.json()) as { id: number; method: string };
      return c.body(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            method: message.method,
            authorization: c.req.header('authorization'),
            organization: c.req.header('x-organization-id'),
            session: c.req.header('mcp-session-id'),
          },
        })}\n\n`,
        200,
        { 'content-type': 'text/event-stream' },
      );
    });
    server = await new Promise<ServerType>(resolve => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    apiUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(() => server.close());

  it('relays a request to the hosted MCP server with its credentials, keeping the caller’s MCP headers', async () => {
    const client = new MastraPlatform({ accessToken: ACCESS_TOKEN, organizationId: 'org_2', apiUrl });

    const response = await client.requestMcp({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'session-1',
        // A caller can't choose the credential or the organization.
        authorization: 'Bearer someone-else',
        'x-organization-id': 'org_9',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    });

    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const data = (await response.text()).match(/^data: (.*)$/m)![1]!;
    expect(JSON.parse(data)).toEqual({
      jsonrpc: '2.0',
      id: 7,
      result: {
        method: 'tools/list',
        authorization: `Bearer ${ACCESS_TOKEN}`,
        organization: 'org_2',
        session: 'session-1',
      },
    });
  });

  it('lists the organizations the session belongs to', async () => {
    const client = new MastraPlatform({ accessToken: ACCESS_TOKEN, organizationId: 'org_1', apiUrl });

    const organizations = await client.listOrganizations();

    expect(organizations.map(o => o.id)).toEqual(['org_1', 'org_2']);
    expect(organizations[0]).toMatchObject({ name: 'First org', role: 'admin', isCurrent: true });
  });

  it('surfaces the server error when the token cannot list organizations', async () => {
    const client = new MastraPlatform({ accessToken: 'sk_org_key', organizationId: 'org_1', apiUrl });

    await expect(client.listOrganizations()).rejects.toMatchObject({ status: 401 });
  });

  it('acts in another organization through withOrganization, without changing the original', async () => {
    delete process.env.MASTRA_PROJECT_ID;
    const first = new MastraPlatform({ accessToken: ACCESS_TOKEN, organizationId: 'org_1', apiUrl });
    const second = first.withOrganization('org_2');

    expect(first.organizationId).toBe('org_1');
    expect(second.organizationId).toBe('org_2');

    orgsSeen.length = 0;
    await second.projects.list();
    await first.projects.list();
    expect(orgsSeen).toEqual(['org_2', 'org_1']);
  });

  it('does not carry the project into the other organization', () => {
    delete process.env.MASTRA_PROJECT_ID;
    const first = new MastraPlatform({
      accessToken: 'sk_session',
      organizationId: 'org_1',
      projectId: 'proj_a',
      apiUrl,
    });
    const second = first.withOrganization('org_2');

    expect(first.projectId).toBe('proj_a');
    expect(() => second.projectId).toThrow('projectId is required');
  });
});
