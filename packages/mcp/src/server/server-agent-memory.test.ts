import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import type { Client } from '@modelcontextprotocol/client';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskRequester } from '../client/tasks/requester';
import { tasksCapabilityEntry } from '../shared/tasks';
import type { MCPDetailedTask } from '../shared/tasks';
import { connectClient, rawRequest, serveHTTP } from './__tests__/harness.mock';
import type { ServedHTTP } from './__tests__/harness.mock';
import { MCPServer } from './server';
import type { MCPServerConfig } from './server';

vi.setConfig({ testTimeout: 20_000 });

const TASKS_CLIENT = { extensions: tasksCapabilityEntry() };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const authFor = (user: string): AuthInfo => ({ token: `${user}-token`, clientId: user, scopes: [] });

/** The user text in the last user message of a model prompt. */
function lastUserText(prompt: unknown): string {
  const messages = Array.isArray(prompt) ? (prompt as Array<{ role?: string; content?: unknown }>) : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .filter((part): part is { type: 'text'; text: string } => (part as { type?: string })?.type === 'text')
        .map(part => part.text)
        .join('');
    }
  }
  return '';
}

interface Probe {
  /** Every prompt the model was given, so continuity is asserted at the model boundary. */
  prompts: unknown[];
}

/** An agent whose model records what it received and answers with the user's words back. */
function makeAgent(probe: Probe, memory: MockMemory) {
  return new Agent({
    id: 'assistant',
    name: 'assistant',
    description: 'Answers questions',
    instructions: 'Answer the question.',
    memory,
    model: new MockLanguageModelV2({
      doGenerate: async ({ prompt }) => {
        probe.prompts.push(prompt);
        return {
          content: [{ type: 'text' as const, text: `answer to: ${lastUserText(prompt)}` }],
          finishReason: 'stop' as const,
          usage,
          warnings: [],
        };
      },
    }),
  });
}

describe('MCPServer generated agent tools and memory identity', () => {
  let served: ServedHTTP | undefined;
  let mastra: Mastra | undefined;
  const clients: Client[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await served?.close();
    served = undefined;
    await mastra?.shutdown();
    mastra = undefined;
  });

  async function start(
    config: Pick<Partial<MCPServerConfig>, 'tasks' | 'mapAuthInfoToUser'> = {},
  ): Promise<{ server: MCPServer; probe: Probe; memory: MockMemory }> {
    const probe: Probe = { prompts: [] };
    const memory = new MockMemory();
    const server = new MCPServer({
      id: 'agent-memory',
      name: 'Agent memory',
      version: '1.0.0',
      tools: {},
      agents: { assistant: makeAgent(probe, memory) },
      ...config,
    });
    mastra = new Mastra({ logger: false, storage: new InMemoryStore(), mcpServers: { 'agent-memory': server } });
    served = await serveHTTP(server, { auth: req => authFor(String(req.headers['x-test-user'] ?? 'alice')) });
    return { server, probe, memory };
  }

  async function call(name: string, args: Record<string, unknown> = {}, { tasks = false, user = 'alice' } = {}) {
    const response = await rawRequest(served!.url, {
      method: 'tools/call',
      params: { name, arguments: args },
      capabilities: tasks ? TASKS_CLIENT : {},
      headers: { 'x-test-user': user, 'mcp-name': name },
    });
    return response.json();
  }

  /** The tool output the ask_ tool returned, as the caller's client would parse it. */
  function outputOf(result: { content?: Array<{ text?: string }> }): Record<string, any> {
    return JSON.parse(result.content?.[0]?.text ?? 'null');
  }

  async function requester(user = 'alice') {
    const client = await connectClient(served!.url, {}, { 'x-test-user': user });
    clients.push(client);
    return new TaskRequester(client);
  }

  async function waitFor(tasks: TaskRequester, taskId: string, status: MCPDetailedTask['status']) {
    for (let i = 0; i < 300; i++) {
      const task = await tasks.get(taskId);
      if (task.status === status) return task;
      await sleep(25);
    }
    throw new Error(`task never reached ${status}`);
  }

  const taskText = (task: MCPDetailedTask) =>
    JSON.parse((task.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, any>;

  it('advertises optional threadId and resourceId and continues an explicit thread across calls', async () => {
    const { server, probe, memory } = await start();

    // The generated tool takes the two identity ids the built-in server MCP endpoint accepts.
    expect(server.getToolInfo('ask_assistant')).toMatchObject({
      toolType: 'agent',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          threadId: { type: 'string' },
          resourceId: { type: 'string' },
        },
        required: ['message'],
        additionalProperties: false,
      },
    });

    const first = await call('ask_assistant', {
      message: 'what is a pineapple',
      threadId: 'thread-1',
      resourceId: 'resource-1',
    });
    expect(first.result.isError).toBe(false);
    expect(outputOf(first.result)).toMatchObject({ text: 'answer to: what is a pineapple', threadId: 'thread-1' });

    const second = await call('ask_assistant', {
      message: 'and a zebra',
      threadId: 'thread-1',
      resourceId: 'resource-1',
    });
    expect(second.result.isError).toBe(false);

    // The second call reached the model with the first turn in its prompt, and the store kept both turns.
    expect(JSON.stringify(probe.prompts[1])).toContain('what is a pineapple');
    const { messages } = await memory.recall({ threadId: 'thread-1' });
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(JSON.stringify(messages)).toContain('what is a pineapple');
    expect(JSON.stringify(messages)).toContain('and a zebra');
    expect(await memory.getThreadById({ threadId: 'thread-1' })).toMatchObject({ resourceId: 'resource-1' });
  });

  it('mints a thread for a resource-only call and continues it when the caller passes the returned threadId', async () => {
    const { probe, memory } = await start();

    const first = await call('ask_assistant', { message: 'hello world', resourceId: 'resource-2' });
    expect(first.result.isError).toBe(false);
    const minted = outputOf(first.result).threadId;
    expect(typeof minted).toBe('string');
    expect(await memory.getThreadById({ threadId: minted })).toMatchObject({ resourceId: 'resource-2' });

    const second = await call('ask_assistant', { message: 'follow up', threadId: minted, resourceId: 'resource-2' });
    expect(second.result.isError).toBe(false);
    expect(outputOf(second.result).threadId).toBe(minted);
    expect(JSON.stringify(probe.prompts[1])).toContain('hello world');
  });

  it('leaves a call without any identity stateless, as it was before', async () => {
    const { probe, memory } = await start();

    const first = await call('ask_assistant', { message: 'pineapple' });
    expect(first.result.isError).toBe(false);
    expect(outputOf(first.result).threadId).toBeUndefined();

    const second = await call('ask_assistant', { message: 'zebra' });
    expect(second.result.isError).toBe(false);
    // Nothing was remembered: the second prompt holds only the second question.
    expect(JSON.stringify(probe.prompts[1])).not.toContain('pineapple');
    const { threads } = await memory.listThreads({});
    expect(threads).toEqual([]);
  });

  it('uses the trusted request-context identity over the ids the caller sent', async () => {
    const { memory, probe } = await start({
      mapAuthInfoToUser: ({ requestContext }) => {
        // What a deployment's auth layer does: it sets the authenticated identity on the context.
        requestContext.set(MASTRA_THREAD_ID_KEY, 'trusted-thread');
        requestContext.set(MASTRA_RESOURCE_ID_KEY, 'trusted-resource');
        return { id: 'trusted-user' };
      },
    });

    const result = await call('ask_assistant', {
      message: 'hello',
      threadId: 'caller-thread',
      resourceId: 'caller-resource',
    });
    expect(result.result.isError).toBe(false);
    expect(outputOf(result.result).threadId).toBe('trusted-thread');

    expect(await memory.getThreadById({ threadId: 'caller-thread' })).toBeNull();
    expect(await memory.getThreadById({ threadId: 'trusted-thread' })).toMatchObject({
      resourceId: 'trusted-resource',
    });
    expect(JSON.stringify(probe.prompts[0])).toContain('hello');
  });

  it('rejects selecting a thread owned by another resource under a trusted identity, without a model call or rewrite', async () => {
    const { memory, probe } = await start({
      mapAuthInfoToUser: ({ requestContext }) => {
        // The deployment authenticates resource-b; the caller tries to reach resource-a's thread.
        requestContext.set(MASTRA_RESOURCE_ID_KEY, 'resource-b');
        return { id: 'user-b' };
      },
    });

    const owned = await memory.createThread({ threadId: 'thread-of-a', resourceId: 'resource-a' });

    const result = await call('ask_assistant', { message: 'hijack', threadId: 'thread-of-a' });

    // Core refuses the cross-resource selection before the model runs.
    expect(result.result.isError).toBe(true);
    expect(JSON.stringify(result.result)).toContain('AGENT_MEMORY_THREAD_RESOURCE_MISMATCH');
    expect(probe.prompts).toEqual([]);

    // The rejection neither re-homes the thread nor creates another one.
    const after = await memory.getThreadById({ threadId: 'thread-of-a' });
    expect(after).toMatchObject({ resourceId: 'resource-a', updatedAt: owned.updatedAt });
    expect((await memory.listThreads({})).threads).toHaveLength(1);
  });

  it('keeps memory identity when the ask_ tool runs as an MCP task', async () => {
    const { probe, memory } = await start({ tasks: { agents: { assistant: 'always' } } });

    const first = await call(
      'ask_assistant',
      { message: 'task topic', threadId: 'task-thread', resourceId: 'task-resource' },
      { tasks: true },
    );
    expect(first.result).toMatchObject({ resultType: 'task' });
    const done = await waitFor(await requester(), first.result.taskId, 'completed');
    expect(done.result).toMatchObject({ isError: false });
    expect(taskText(done)).toMatchObject({ threadId: 'task-thread' });

    const second = await call(
      'ask_assistant',
      { message: 'task follow up', threadId: 'task-thread', resourceId: 'task-resource' },
      { tasks: true },
    );
    const done2 = await waitFor(await requester(), second.result.taskId, 'completed');
    expect(done2.result).toMatchObject({ isError: false });

    expect(JSON.stringify(probe.prompts[1])).toContain('task topic');
    expect(await memory.getThreadById({ threadId: 'task-thread' })).toMatchObject({ resourceId: 'task-resource' });
  });

  it('uses memory through executeTool with a thread from the caller and a trusted resource, refusing a thread with no resource', async () => {
    const { server, memory } = await start();

    // Studio sends a thread id; the deployment's trusted context supplies the resource.
    const trusted = new RequestContext();
    trusted.set(MASTRA_RESOURCE_ID_KEY, 'studio-resource');
    const completed = await server.executeTool(
      'ask_assistant',
      { message: 'studio hello', threadId: 'studio-thread' },
      { requestContext: trusted },
    );
    expect(completed).toMatchObject({ status: 'completed', output: { threadId: 'studio-thread' } });
    expect(await memory.getThreadById({ threadId: 'studio-thread' })).toMatchObject({ resourceId: 'studio-resource' });

    // A thread with no resource anywhere is the core's error, not a silent stateless answer.
    await expect(
      server.executeTool(
        'ask_assistant',
        { message: 'orphan', threadId: 'orphan-thread' },
        { requestContext: new RequestContext() },
      ),
    ).rejects.toMatchObject({ id: 'MCP_SERVER_TOOL_EXECUTE_FAILED' });
    expect(await memory.getThreadById({ threadId: 'orphan-thread' })).toBeNull();
  });
});
