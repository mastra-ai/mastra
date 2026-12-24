import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { Message } from 'chat';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Agent } from '../../agent';
import { createDurableAgent, createEventedAgent, EventedAgent } from '../../agent/durable';
import { DurableStepIds } from '../../agent/durable/constants';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { ConsoleLogger } from '../../logger';
import { useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { Mastra } from '../../mastra';
import { MCPServerBase } from '../../mcp';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { LocalFilesystem, Workspace } from '../../workspace';
import { AgentChannels } from '../agent-channels';
import { ChatChannelGenerativeUIProcessor } from '../generative-ui';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '../output-processor';
import type { ChannelConfig } from '../types';

// Minimal mock adapter satisfying the Chat SDK Adapter interface
function createMockAdapter(name: string) {
  return {
    name,
    postMessage: async () => ({ id: 'msg-1', text: '' }),
    editMessage: async () => {},
    deleteMessage: async () => {},
    addReaction: async () => {},
    removeReaction: async () => {},
    handleWebhook: async () => new Response('ok'),
    initialize: async () => {},
    fetchMessages: async () => [],
    encodeThreadId: (...parts: string[]) => parts.join(':'),
    decodeThreadId: (id: string) => id.split(':'),
    channelIdFromThreadId: (id: string) => id.split(':').slice(0, 2).join(':'),
    renderFormatted: (t: string) => t,
    fetchThread: async () => null,
    startTyping: async () => {},
    parseMessage: (raw: unknown) => raw,
    userName: 'Bot',
  } as any;
}

class TestMCPServer extends MCPServerBase {
  convertTools() {
    return {};
  }
  async startStdio() {}
  async startSSE() {}
  async startHonoSSE() {
    return undefined;
  }
  async startHTTP() {}
  async close() {}
  getServerInfo(): any {
    return {};
  }
  getServerDetail(): any {
    return {};
  }
  getToolListInfo() {
    return { tools: [] };
  }
  getToolInfo() {
    return undefined;
  }
  async executeTool() {
    return {};
  }
  async readResource() {
    return { contents: [] };
  }
  async listResources() {
    return { resources: [] };
  }
}

function createTestAgent(id: string, options?: { channels?: ChannelConfig }) {
  return new Agent({
    id,
    name: `Test Agent ${id}`,
    instructions: 'You are a test agent',
    model: new MockLanguageModelV2({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        content: [{ type: 'text', text: 'Hello' }],
        warnings: [],
      }),
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 't-1' },
          { type: 'text-delta', id: 't-1', delta: 'Hello' },
          { type: 'text-end', id: 't-1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
        ]),
      }),
    }),
    channels: options?.channels,
  });
}

describe('Mastra Channel Integration', () => {
  describe('agent-level channel registration', () => {
    it('creates AgentChannels when channels are provided', () => {
      const agent = createTestAgent('bot-1', {
        channels: { adapters: { discord: createMockAdapter('discord') } },
      });
      expect(agent.getChannels()).not.toBeNull();
    });

    it('returns null AgentChannels when no channels', () => {
      const agent = createTestAgent('no-channels');
      expect(agent.getChannels()).toBeNull();
    });

    it('exposes adapters through AgentChannels', () => {
      const agent = createTestAgent('bot-1', {
        channels: {
          adapters: {
            discord: createMockAdapter('discord'),
            slack: createMockAdapter('slack'),
          },
        },
      });
      const channels = agent.getChannels()!;
      expect(Object.keys(channels.adapters)).toEqual(['discord', 'slack']);
    });
  });

  describe('mastra-level channel aggregation', () => {
    it('aggregates AgentChannels instances from agents', () => {
      const agent1 = createTestAgent('agent1', {
        channels: { adapters: { discord: createMockAdapter('discord') } },
      });
      const agent2 = createTestAgent('agent2', {
        channels: { adapters: { slack: createMockAdapter('slack') } },
      });

      const mastra = new Mastra({
        logger: false,
        agents: { agent1, agent2 },
        storage: new InMemoryStore(),
      });

      const channels = mastra.getChannels();
      expect(Object.keys(channels)).toEqual(['agent1', 'agent2']);
    });

    it('returns empty when no agents have channels', () => {
      const agent = createTestAgent('no-channels');
      const mastra = new Mastra({
        logger: false,
        agents: { agent },
      });
      expect(mastra.getChannels()).toEqual({});
    });
  });

  describe('logger propagation', () => {
    it('propagates the Mastra logger to AgentChannels when registered', () => {
      const agent = createTestAgent('bot-1', {
        channels: { adapters: { discord: createMockAdapter('discord') } },
      });

      const mastra = new Mastra({
        agents: { 'bot-1': agent },
        storage: new InMemoryStore(),
      });

      const channels = mastra.getChannels()['bot-1']!;
      // AgentChannels.__setLogger stores the logger on its internal field; assert
      // a logger has been propagated from the agent (Mastra wires a DualLogger
      // on register) rather than remaining unset.
      const channelLogger = (channels as any).logger;
      expect(channelLogger).toBeDefined();
      expect(typeof channelLogger.info).toBe('function');
      expect(typeof channelLogger.debug).toBe('function');
      expect(typeof channelLogger.warn).toBe('function');
    });
  });

  describe('webhook route auto-wiring', () => {
    it('adds channel webhook routes to server config', () => {
      const agent = createTestAgent('bot-1', {
        channels: { adapters: { discord: createMockAdapter('discord') } },
      });

      const mastra = new Mastra({
        logger: false,
        agents: { 'bot-1': agent },
        storage: new InMemoryStore(),
      });

      const server = mastra.getServer();
      const paths = (server?.apiRoutes ?? []).map(r => r.path);
      expect(paths).toContain('/api/agents/bot-1/channels/discord/webhook');
    });

    it('merges channel routes with existing server routes', () => {
      const agent = createTestAgent('bot-1', {
        channels: { adapters: { discord: createMockAdapter('discord') } },
      });

      const mastra = new Mastra({
        logger: false,
        agents: { 'bot-1': agent },
        storage: new InMemoryStore(),
        server: {
          apiRoutes: [
            {
              path: '/api/custom',
              method: 'GET',
              createHandler: async () => async () => new Response('ok'),
            },
          ],
        },
      });

      const server = mastra.getServer();
      const paths = (server?.apiRoutes ?? []).map(r => r.path);
      expect(paths).toContain('/api/custom');
      expect(paths).toContain('/api/agents/bot-1/channels/discord/webhook');
      expect(paths.length).toBe(2);
    });

    it.each([
      ['only through an MCP server', false],
      ['through an MCP server and in agents', true],
    ])('keeps channel routes of an agent registered %s', (_label, alsoInAgents) => {
      const agent = createTestAgent('bot-1', {
        channels: { adapters: { discord: createMockAdapter('discord') } },
      });

      const mastra = new Mastra({
        logger: false,
        ...(alsoInAgents ? { agents: { 'bot-1': agent } } : {}),
        mcpServers: {
          mcp: new TestMCPServer({ name: 'mcp', version: '1.0.0', tools: {}, agents: { 'bot-1': agent } }),
        },
        storage: new InMemoryStore(),
        server: {
          apiRoutes: [
            {
              path: '/api/custom',
              method: 'GET',
              createHandler: async () => async () => new Response('ok'),
            },
          ],
        },
      });

      const paths = (mastra.getServer()?.apiRoutes ?? []).map(r => r.path);
      expect(paths).toEqual(['/api/custom', '/api/agents/bot-1/channels/discord/webhook']);
    });
  });

  describe('channel initialization error handling', () => {
    it('logs an error instead of swallowing the rejection when channel initialization fails', async () => {
      const logger = new ConsoleLogger({ level: 'error' });
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      // Force initialization to fail. Registration fires channel init as a
      // background promise; previously that rejection was swallowed by an
      // un-awaited `void initialize()`, leaving the channel silently dead.
      const initSpy = vi
        .spyOn(AgentChannels.prototype, 'initialize')
        .mockRejectedValue(new Error('channel init failed'));

      try {
        const agent = createTestAgent('bot-1', {
          channels: { adapters: { discord: createMockAdapter('discord') } },
        });

        new Mastra({ logger, agents: { 'bot-1': agent }, storage: new InMemoryStore() });

        await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('Failed to initialize channels for agent bot-1'),
          expect.any(Error),
        );
      } finally {
        initSpy.mockRestore();
      }
    });
  });
});

const seenRunIds = new Set<string>();

// Exercise the Chat SDK ingress, not wrapper.stream(): binding the inner Agent
// still renders a reply but silently loses durable snapshots and observation.
describe.each(['plain', 'durable', 'evented'] as const)('%s inbound channel execution', engine => {
  const getLLM = useLoopScenarioAimock();

  it.each([
    { attachment: 'late', decision: undefined },
    { attachment: 'late-history', decision: undefined },
    { attachment: 'config', decision: undefined },
    { attachment: 'instance', decision: undefined },
    { attachment: 'replacement', decision: undefined },
    { attachment: 'late', decision: 'approve' },
    { attachment: 'late', decision: 'deny' },
    ...(engine === 'plain'
      ? []
      : ([
          { attachment: 'fork', decision: undefined },
          { attachment: 'fork', decision: 'approve' },
          { attachment: 'fork', decision: 'deny' },
          { attachment: 'rebind', decision: undefined },
          { attachment: 'id-config', decision: undefined },
          { attachment: 'id-fork', decision: undefined },
          { attachment: 'id-late', decision: undefined },
          { attachment: 'id-late', decision: 'approve' },
          { attachment: 'id-late', decision: 'deny' },
        ] as const)),
  ] as const)(
    'keeps the execution owner with $attachment channels ($decision)',
    async ({ attachment, decision }) => {
      // Durable run IDs bypass Mastra.generateId; don't reuse the global UUID
      // fixture's sequence while previous cases may still hold resume claims.
      const realCrypto = await vi.importActual<typeof import('node:crypto')>('node:crypto');
      vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(realCrypto.randomUUID);
      const llm = getLLM();
      if (decision) {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            toolCalls: [{ id: 'approval-1', name: 'sendEmail', arguments: { to: 'alice@example.com' } }],
          },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Channel answer' });
      } else {
        llm.on({ endpoint: 'chat' }, { content: 'Channel answer' });
      }
      const execute = vi.fn(async () => ({ sent: true }));
      const gate = Promise.withResolvers<void>();
      // Hold the real provider's HTTP request so snapshots can be inspected
      // before evented terminal cleanup deletes them.
      const server = createServer(async (request, response) => {
        const body: Buffer[] = [];
        for await (const chunk of request) body.push(Buffer.from(chunk));
        await gate.promise;
        const upstream = await fetch(`${llm.url}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: Buffer.concat(body),
        });
        response.writeHead(upstream.status, Object.fromEntries(upstream.headers));
        response.end(Buffer.from(await upstream.arrayBuffer()));
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing model server address');
      const storage = new InMemoryStore();
      const adapter = createMockAdapter('slack');
      adapter.userName = 'TestBot';
      adapter.isDM = () => false;
      adapter.fetchMessages = async () => ({ messages: [] });
      adapter.postMessage = vi.fn(async () => ({ id: 'reply', text: '' }));
      adapter.editMessage = vi.fn(async () => {});
      const testId = `${engine}-${attachment}-${decision ?? 'message'}-${randomUUID()}`;
      const overriddenId = attachment === 'id-config' || attachment === 'id-late' || attachment === 'id-fork';
      const forked = attachment === 'fork' || attachment === 'id-fork';
      const threadId = `thread-${testId}`;
      const resourceId = 'channel-user';
      const config = {
        adapters: { slack: { adapter, streaming: false } },
        resolveThreadId: () => threadId,
        resolveResourceId: () => resourceId,
      };
      let channels = new AgentChannels(config);
      const runIds = new Set<string>();
      const inner = new Agent({
        id: `channel-${testId}`,
        name: 'TestBot',
        instructions: 'Answer the message.',
        model: createOpenAI({ baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'test' }).chat('gpt-4o'),
        memory: new MockMemory({ storage }),
        tools: decision
          ? {
              sendEmail: createTool({
                id: 'sendEmail',
                description: 'Send an email',
                inputSchema: z.object({ to: z.string().email() }),
                requireApproval: true,
                execute,
              }),
            }
          : undefined,
        ...(attachment === 'config' || attachment === 'id-config'
          ? { channels: config }
          : attachment === 'instance' || forked
            ? { channels }
            : {}),
      });
      const wrapperOptions = { agent: inner, ...(overriddenId ? { id: `durable-${testId}` } : {}) };
      const agent =
        engine === 'plain'
          ? inner
          : engine === 'durable'
            ? createDurableAgent(wrapperOptions)
            : overriddenId
              ? new EventedAgent(wrapperOptions)
              : createEventedAgent({ agent: inner });
      const memoryCallStacks: string[] = [];
      if (attachment === 'late-history') {
        const getMemory = agent.getMemory.bind(agent);
        vi.spyOn(agent, 'getMemory').mockImplementation((...args) => {
          memoryCallStacks.push(new Error().stack ?? '');
          return getMemory(...args);
        });
      }
      if (
        attachment === 'late' ||
        attachment === 'late-history' ||
        attachment === 'replacement' ||
        attachment === 'id-late' ||
        attachment === 'rebind'
      )
        agent.setChannels(channels);
      else channels = agent.getChannels()!;
      if (attachment === 'rebind') inner.setChannels(channels);
      const mastra = new Mastra({
        logger: false,
        storage,
        agents: { agent },
      });
      const workflowEvents: string[] = [];
      let detach: (() => void) | undefined;
      let delivery: Promise<void> | undefined;
      const subscription = await agent.subscribeToThread({ threadId, resourceId });
      const subscribed = (async () => {
        for await (const part of subscription.stream) {
          if (part.runId) runIds.add(part.runId);
        }
      })();
      try {
        await mastra.startWorkers();
        await mastra.pubsub.subscribe('workflows', async event => {
          workflowEvents.push(event.type);
        });
        if (engine === 'evented' && 'getWorkflow' in agent) {
          expect(agent.getWorkflow().engineType).toBe('evented');
        }
        if (overriddenId) {
          const memoryStore = await storage.getStore('memory');
          await memoryStore!.saveThread({
            thread: {
              id: threadId,
              resourceId,
              title: 'Existing channel conversation',
              createdAt: new Date(),
              updatedAt: new Date(),
              metadata: {
                channel_platform: 'slack',
                channel_externalThreadId: 'C1:thread',
                channel_externalChannelId: 'C1:thread',
                channel_ownerId: inner.id,
                channel_subscribed: 'true',
              },
            },
          });
        }
        await channels.initialize(mastra);
        if (attachment === 'replacement') {
          await channels.close();
          channels = new AgentChannels(config);
          agent.setChannels(channels);
          agent.setChannels(channels);
          await channels.initialize(mastra);
        }
        expect(agent.getChannels()).toBe(channels);
        expect(inner.getChannels()).toBe(channels);
        if (forked && !decision) {
          agent.__fork().__updateInstructions('Transient fork instructions must not handle channel messages.');
        }
        if (overriddenId) {
          expect(channels.getWebhookRoutes().map(route => route.path)).toContain(
            `/api/agents/${inner.id}/channels/slack/webhook`,
          );
        }
        const message: Message = {
          id: 'inbound-1',
          threadId: 'C1:thread',
          text: overriddenId ? 'Continue our existing conversation' : '@TestBot hello',
          formatted: { type: 'root', children: [] },
          raw: {},
          attachments: [],
          author: { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false },
          metadata: { dateSent: new Date(), edited: false },
        };
        if (attachment === 'late-history') {
          adapter.fetchMessages = async () => ({
            messages: [
              {
                ...message,
                id: 'prior-1',
                text: 'Earlier question from the platform thread',
                metadata: { dateSent: new Date(Date.now() - 60_000), edited: false },
              },
            ],
          });
        }
        const sdk = channels.sdk as unknown as {
          processMessage(adapter: unknown, threadId: string, message: Message): Promise<void>;
        };
        delivery = sdk.processMessage(adapter, message.threadId, message);
        await vi.waitFor(() => expect(subscription.activeRunId()).toBeTruthy(), { timeout: 5000 });
        const runId = subscription.activeRunId()!;
        expect(seenRunIds.has(runId), 'channel cases must not share durable run identities').toBe(false);
        seenRunIds.add(runId);
        runIds.add(runId);
        let observed: Promise<string> | undefined;
        if (engine !== 'plain' && 'observe' in agent) {
          const workflows = await storage.getStore('workflows');
          await vi.waitFor(
            async () => {
              const snapshot = await workflows!.getWorkflowRunById({
                runId,
                workflowName: DurableStepIds.AGENTIC_LOOP,
              });
              expect(snapshot, 'inbound turns must persist a durable run').not.toBeNull();
            },
            { timeout: 5000 },
          );
          if (!decision) {
            const observer = await agent.observe(runId);
            detach = observer.detach;
            observed = (async () => {
              let text = '';
              for await (const part of observer.fullStream) {
                if (part.type === 'text-delta') text += part.payload.text;
              }
              return text;
            })();
          }
        }
        gate.resolve();
        if (decision) {
          await vi.waitFor(
            () => {
              expect(JSON.stringify([adapter.postMessage.mock.calls, adapter.editMessage.mock.calls])).toContain(
                'tool_approve:approval-1',
              );
            },
            { timeout: 5000 },
          );
          if (engine !== 'plain') {
            const workflows = await storage.getStore('workflows');
            await vi.waitFor(
              async () => {
                const snapshot = await workflows!.getWorkflowRunById({
                  runId,
                  workflowName: DurableStepIds.AGENTIC_LOOP,
                });
                expect(snapshot?.snapshot.status).toBe('suspended');
              },
              { timeout: 5000 },
            );
          }
          expect(execute).not.toHaveBeenCalled();
          if (attachment === 'fork') {
            agent.__fork().__updateInstructions('Transient fork instructions must not handle channel messages.');
          }
          const actions = channels.sdk as unknown as {
            processAction(event: unknown): Promise<void>;
          };
          await actions.processAction({
            actionId: `tool_${decision}:approval-1`,
            adapter,
            messageId: 'reply',
            threadId: message.threadId,
            thread: { id: message.threadId, channelId: 'C1', isDM: false },
            user: message.author,
            raw: {},
          });
        }
        await vi.waitFor(
          () => {
            expect(JSON.stringify(adapter.postMessage.mock.calls)).toContain('Channel answer');
          },
          { timeout: 5000 },
        );
        expect(execute).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0);
        expect(adapter.postMessage).toHaveBeenCalledTimes(decision ? 2 : 1);
        expect(llm.getRequests()).toHaveLength(decision ? 2 : 1);
        expect(JSON.stringify(llm.getRequests().map(request => request.body))).not.toContain(
          'Transient fork instructions',
        );
        expect(runIds.size).toBe(1);
        if (attachment === 'late-history') {
          const memoryStore = await storage.getStore('memory');
          const { messages } = await memoryStore!.listMessages({ threadId, perPage: 100 });
          const historyRows = messages.filter(row => row.id === `thread-history:${threadId}:prior-1`);
          expect(historyRows).toHaveLength(1);
          expect(historyRows[0]?.content.metadata?.signal?.attributes).toMatchObject({
            source: 'thread-history',
            messageId: 'prior-1',
          });
          expect(JSON.stringify(historyRows[0]?.content)).toContain('Earlier question from the platform thread');
          expect(
            memoryCallStacks.some(stack => stack.includes('persistThreadHistorySignals')),
            'first-mention history must read memory through the execution owner',
          ).toBe(true);
        }
        if (overriddenId) {
          const memoryStore = await storage.getStore('memory');
          const { threads } = await memoryStore!.listThreads({ filter: { resourceId } });
          expect(threads).toHaveLength(1);
          expect(threads[0]).toMatchObject({ id: threadId, metadata: { channel_ownerId: inner.id } });
        }
        if (engine === 'evented') {
          expect(workflowEvents).toContain('workflow.start');
          expect(workflowEvents.some(type => type.startsWith('workflow.step'))).toBe(true);
        }
        subscription.abort();
        await delivery;
        if (observed) expect(await observed).toContain('Channel answer');
      } finally {
        gate.resolve();
        subscription.abort();
        detach?.();
        await delivery;
        await subscription.unsubscribe();
        await subscribed;
        await channels.close();
        await mastra.stopWorkers();
        await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      }
    },
    20_000,
  );
});

// One bot, two engines: the host pins each Mastra thread to the default
// durable agent or the evented one, and channel traffic must follow the pin.
describe('per-thread dispatchAgent', () => {
  const getLLM = useLoopScenarioAimock();

  async function setup(options: {
    decision?: 'approve' | 'deny';
    dispatchAgent?: ChannelConfig['dispatchAgent'] | 'evented-thread';
  }) {
    const realCrypto = await vi.importActual<typeof import('node:crypto')>('node:crypto');
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(realCrypto.randomUUID);
    const llm = getLLM();
    if (options.decision) {
      llm.on(
        { endpoint: 'chat', hasToolResult: false },
        { toolCalls: [{ id: 'approval-1', name: 'sendEmail', arguments: { to: 'alice@example.com' } }] },
      );
      llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Channel answer' });
    } else {
      llm.on({ endpoint: 'chat' }, { content: 'Channel answer' });
    }
    const execute = vi.fn(async () => ({ sent: true }));
    const storage = new InMemoryStore();
    const adapter = createMockAdapter('slack');
    adapter.userName = 'TestBot';
    adapter.isDM = () => false;
    adapter.fetchMessages = async () => ({ messages: [] });
    adapter.postMessage = vi.fn(async () => ({ id: 'reply', text: '' }));
    adapter.editMessage = vi.fn(async () => {});
    const testId = randomUUID();
    const resourceId = 'channel-user';
    const threadFor = (chatThreadId: string) => `thread-${testId}-${chatThreadId.replace(':', '-')}`;
    const eventedThreadId = threadFor('C2:thread');
    const hookCalls: Array<{ threadId: string; resourceId: string; channel: unknown }> = [];
    let evented: EventedAgent | undefined;
    const inner = new Agent({
      id: `dispatch-${testId}`,
      name: 'TestBot',
      instructions: 'Answer the message.',
      model: createOpenAI({ baseURL: `${llm.url.replace(/\/+$/, '')}/v1`, apiKey: 'test' }).chat('gpt-4o'),
      memory: new MockMemory({ storage }),
      tools: options.decision
        ? {
            sendEmail: createTool({
              id: 'sendEmail',
              description: 'Send an email',
              inputSchema: z.object({ to: z.string().email() }),
              requireApproval: true,
              execute,
            }),
          }
        : undefined,
      channels: {
        adapters: { slack: { adapter, streaming: false } },
        resolveResourceId: () => resourceId,
        resolveThreadId: ({ thread }) => threadFor(thread.id),
        dispatchAgent:
          options.dispatchAgent === 'evented-thread'
            ? args => {
                hookCalls.push({ ...args, channel: args.requestContext.get('channel') });
                return args.threadId === eventedThreadId ? evented : undefined;
              }
            : options.dispatchAgent,
      },
    });
    evented = new EventedAgent({ agent: inner, id: `evented-${testId}` });
    // Constructed last, so the durable agent stays the channel's default target.
    const durable = createDurableAgent({ agent: inner });
    const channels = inner.getChannels()!;
    const sendMessage = {
      durable: vi.spyOn(durable, 'sendMessage'),
      evented: vi.spyOn(evented, 'sendMessage'),
      inner: vi.spyOn(inner, 'sendMessage'),
    };
    const sendToolApproval = {
      durable: vi.spyOn(durable, 'sendToolApproval'),
      evented: vi.spyOn(evented, 'sendToolApproval'),
    };
    const mastra = new Mastra({ logger: false, storage, agents: { durable, evented } });
    await mastra.startWorkers();
    await channels.initialize(mastra);
    const sdk = channels.sdk as unknown as {
      processMessage(adapter: unknown, threadId: string, message: Message): Promise<void>;
      processAction(event: unknown): Promise<void>;
    };
    const messageOn = (chatThreadId: string): Message => ({
      id: `inbound-${chatThreadId}`,
      threadId: chatThreadId,
      text: '@TestBot hello',
      formatted: { type: 'root', children: [] },
      raw: {},
      attachments: [],
      author: { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false },
      metadata: { dateSent: new Date(), edited: false },
    });
    const close = async () => {
      await channels.close();
      await mastra.stopWorkers();
    };
    return {
      adapter,
      channels,
      sdk,
      messageOn,
      execute,
      llm,
      hookCalls,
      threadFor,
      eventedThreadId,
      resourceId,
      evented,
      durable,
      sendMessage,
      sendToolApproval,
      close,
    };
  }

  const answers = (adapter: ReturnType<typeof createMockAdapter>) =>
    JSON.stringify(adapter.postMessage.mock.calls).split('Channel answer').length - 1;

  it('routes inbound messages on one AgentChannels to the agent pinned for each thread', async () => {
    const ctx = await setup({ dispatchAgent: 'evented-thread' });
    try {
      expect(ctx.evented.getWorkflow().engineType).toBe('evented');
      expect(ctx.durable.getWorkflow().engineType).not.toBe('evented');

      await ctx.sdk.processMessage(ctx.adapter, 'C1:thread', ctx.messageOn('C1:thread'));
      await vi.waitFor(() => expect(answers(ctx.adapter)).toBe(1), { timeout: 5000 });
      await ctx.sdk.processMessage(ctx.adapter, 'C2:thread', ctx.messageOn('C2:thread'));
      await vi.waitFor(() => expect(answers(ctx.adapter)).toBe(2), { timeout: 5000 });

      expect(ctx.sendMessage.durable).toHaveBeenCalledTimes(1);
      expect(ctx.sendMessage.durable.mock.calls[0]?.[1]).toMatchObject({
        threadId: ctx.threadFor('C1:thread'),
        resourceId: ctx.resourceId,
      });
      expect(ctx.sendMessage.evented).toHaveBeenCalledTimes(1);
      expect(ctx.sendMessage.evented.mock.calls[0]?.[1]).toMatchObject({
        threadId: ctx.eventedThreadId,
        resourceId: ctx.resourceId,
      });
      expect(ctx.sendMessage.inner).not.toHaveBeenCalled();
      expect(ctx.llm.getRequests()).toHaveLength(2);
      // The hook sees the mapped thread and the populated channel context.
      expect(ctx.hookCalls.map(call => call.threadId)).toEqual(
        expect.arrayContaining([ctx.threadFor('C1:thread'), ctx.eventedThreadId]),
      );
      for (const call of ctx.hookCalls) {
        expect(call.resourceId).toBe(ctx.resourceId);
        expect(call.channel).toMatchObject({ platform: 'slack' });
      }
    } finally {
      await ctx.close();
    }
  }, 20_000);

  it.each(['approve', 'deny'] as const)(
    'resumes a %s click on the agent pinned for the card thread',
    async decision => {
      const ctx = await setup({ decision, dispatchAgent: 'evented-thread' });
      try {
        // The suspended run keeps the delivery open until the click resumes it.
        const delivery = ctx.sdk.processMessage(ctx.adapter, 'C2:thread', ctx.messageOn('C2:thread'));
        await vi.waitFor(
          () => {
            expect(JSON.stringify([ctx.adapter.postMessage.mock.calls, ctx.adapter.editMessage.mock.calls])).toContain(
              'tool_approve:approval-1',
            );
          },
          { timeout: 5000 },
        );
        expect(ctx.execute).not.toHaveBeenCalled();
        await ctx.sdk.processAction({
          actionId: `tool_${decision}:approval-1`,
          adapter: ctx.adapter,
          messageId: 'reply',
          threadId: 'C2:thread',
          thread: { id: 'C2:thread', channelId: 'C2', isDM: false },
          user: ctx.messageOn('C2:thread').author,
          raw: {},
        });
        await vi.waitFor(() => expect(answers(ctx.adapter)).toBe(1), { timeout: 5000 });
        await delivery;

        expect(ctx.sendToolApproval.evented).toHaveBeenCalledTimes(1);
        expect(ctx.sendToolApproval.evented.mock.calls[0]?.[0]).toMatchObject({
          toolCallId: 'approval-1',
          approved: decision === 'approve',
          threadId: ctx.eventedThreadId,
          resourceId: ctx.resourceId,
        });
        expect(ctx.sendToolApproval.durable).not.toHaveBeenCalled();
        expect(ctx.sendMessage.durable).not.toHaveBeenCalled();
        expect(ctx.execute).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0);
        expect(ctx.llm.getRequests()).toHaveLength(2);
      } finally {
        await ctx.close();
      }
    },
    20_000,
  );

  // Platform's shape: plain agents that each pick their engine in config and own their own channels
  // in their own Mastra, sharing storage. The hook returns the evented one; nothing wraps the owner.
  describe('with plain agents that each own their channels', () => {
    async function setupPlain(decision?: 'approve') {
      const realCrypto = await vi.importActual<typeof import('node:crypto')>('node:crypto');
      vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(realCrypto.randomUUID);
      const llm = getLLM();
      if (decision) {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'approval-1', name: 'sendEmail', arguments: { to: 'alice@example.com' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Channel answer' });
      } else {
        llm.on({ endpoint: 'chat' }, { content: 'Channel answer' });
      }
      const execute = vi.fn(async () => ({ sent: true }));
      // Workers share storage and the pubsub backend, nothing else.
      const storage = new InMemoryStore();
      const pubsub = new EventEmitterPubSub();
      const testId = randomUUID();
      const resourceId = 'channel-user';
      const threadFor = (chatThreadId: string) => `thread-${testId}-${chatThreadId.replace(':', '-')}`;
      const eventedThreadId = threadFor('C2:thread');
      const hookFailures: Error[] = [];
      // Platform's pin: chosen once per thread from the first event's context, saved on the thread, and
      // read back by every later event on any worker. Alice's threads pin to evented in this test.
      const pinnedEngine = async (threadId: string, requestContext: RequestContext) => {
        const failure = hookFailures.shift();
        if (failure) throw failure;
        const memory = (await storage.getStore('memory'))!;
        const thread = (await memory.getThreadById({ threadId }))!;
        const saved = thread.metadata?.engine;
        if (saved === 'default' || saved === 'evented') return saved;
        const engine = requestContext.get('channel')?.userId === 'U1' ? 'evented' : 'default';
        await memory.updateThread({
          id: threadId,
          title: thread.title ?? '',
          metadata: { ...thread.metadata, engine },
        });
        return engine;
      };
      const makeAdapter = () => {
        const adapter = createMockAdapter('slack');
        adapter.userName = 'TestBot';
        adapter.isDM = () => false;
        adapter.fetchMessages = async () => ({ messages: [] });
        adapter.postMessage = vi.fn(async () => ({ id: 'reply', text: '' }));
        adapter.editMessage = vi.fn(async () => {});
        return adapter;
      };
      // Both variants come from one agent definition and share its id, as Platform's do.
      const build = (
        engine: 'default' | 'evented',
        adapter: ReturnType<typeof makeAdapter>,
        extra: Partial<ChannelConfig>,
      ) =>
        new Agent({
          id: `plain-${testId}`,
          name: 'TestBot',
          instructions: 'Answer the message.',
          model: createOpenAI({ baseURL: `${llm.url.replace(/\/+$/, '')}/v1`, apiKey: 'test' }).chat('gpt-4o'),
          memory: new MockMemory({ storage }),
          durable: { executionEngine: engine },
          tools: decision
            ? {
                sendEmail: createTool({
                  id: 'sendEmail',
                  description: 'Send an email',
                  inputSchema: z.object({ to: z.string().email() }),
                  requireApproval: true,
                  execute,
                }),
              }
            : undefined,
          channels: {
            adapters: { slack: { adapter, streaming: false } },
            resolveResourceId: () => resourceId,
            resolveThreadId: ({ thread }) => threadFor(thread.id),
            ...extra,
          },
        });
      const closers: (() => Promise<void>)[] = [];
      // One worker process: its own inbound owner and its own cached evented agent, on shared storage.
      const startWorker = async () => {
        const ownerAdapter = makeAdapter();
        const eventedAdapter = makeAdapter();
        let evented: Agent | undefined;
        const owner = build('default', ownerAdapter, {
          dispatchAgent: async ({ threadId, requestContext }) =>
            (await pinnedEngine(threadId, requestContext)) === 'evented' ? evented : undefined,
        });
        evented = build('evented', eventedAdapter, {});
        const ownerChannels = owner.getChannels()!;
        const eventedChannels = evented.getChannels()!;
        const sendMessage = { owner: vi.spyOn(owner, 'sendMessage'), evented: vi.spyOn(evented, 'sendMessage') };
        const sendToolApproval = {
          owner: vi.spyOn(owner, 'sendToolApproval'),
          evented: vi.spyOn(evented, 'sendToolApproval'),
        };
        const ownerMastra = new Mastra({ logger: false, storage, pubsub, agents: { owner } });
        const eventedMastra = new Mastra({ logger: false, storage, pubsub, agents: { evented } });
        await ownerMastra.startWorkers();
        await eventedMastra.startWorkers();
        await ownerChannels.initialize(ownerMastra);
        await eventedChannels.initialize(eventedMastra);
        closers.push(async () => {
          await ownerChannels.close();
          await eventedChannels.close();
          await ownerMastra.stopWorkers();
          await eventedMastra.stopWorkers();
        });
        const sdk = ownerChannels.sdk as unknown as {
          processMessage(adapter: unknown, threadId: string, message: Message): Promise<void>;
          processAction(event: unknown): Promise<void>;
        };
        return {
          owner,
          evented: evented!,
          ownerAdapter,
          ownerChannels,
          eventedChannels,
          sdk,
          sendMessage,
          sendToolApproval,
          replies: () => answers(ownerAdapter) + answers(eventedAdapter),
          cardPosted: () =>
            JSON.stringify([ownerAdapter.postMessage.mock.calls, ownerAdapter.editMessage.mock.calls]).includes(
              'tool_approve:approval-1',
            ),
        };
      };
      const author = (userId: string, userName: string) => ({
        userId,
        userName,
        fullName: userName,
        isBot: false,
        isMe: false,
      });
      const messageOn = (chatThreadId: string): Message => ({
        id: `inbound-${chatThreadId}`,
        threadId: chatThreadId,
        text: '@TestBot hello',
        formatted: { type: 'root', children: [] },
        raw: {},
        attachments: [],
        author: author('U1', 'alice'),
        metadata: { dateSent: new Date(), edited: false },
      });
      const clickOn = (
        worker: Awaited<ReturnType<typeof startWorker>>,
        chatThreadId: string,
        user = author('U1', 'alice'),
      ) =>
        worker.sdk.processAction({
          actionId: 'tool_approve:approval-1',
          adapter: worker.ownerAdapter,
          messageId: 'reply',
          threadId: chatThreadId,
          thread: { id: chatThreadId, channelId: chatThreadId.split(':')[0], isDM: false },
          user,
          raw: {},
        });
      const first = await startWorker();
      const close = async () => {
        for (const closeWorker of closers) await closeWorker();
      };
      return {
        ...first,
        llm,
        execute,
        startWorker,
        messageOn,
        author,
        clickOn,
        hookFailures,
        eventedThreadId,
        resourceId,
        close,
      };
    }

    const ownerOf = (channels: AgentChannels) => (channels as unknown as { agent: unknown }).agent;

    it('runs a pinned thread on the evented plain agent with its own channel processors', async () => {
      const ctx = await setupPlain();
      try {
        await ctx.sdk.processMessage(ctx.ownerAdapter, 'C2:thread', ctx.messageOn('C2:thread'));
        await vi.waitFor(() => expect(ctx.replies()).toBe(1), { timeout: 5000 });

        expect(ctx.sendMessage.evented).toHaveBeenCalledTimes(1);
        expect(ctx.sendMessage.evented.mock.calls[0]?.[1]).toMatchObject({
          threadId: ctx.eventedThreadId,
          resourceId: ctx.resourceId,
        });
        expect(ctx.sendMessage.owner).not.toHaveBeenCalled();
        // The evented agent's own channel input processors shaped the prompt.
        expect(ctx.llm.getRequests()).toHaveLength(1);
        expect(JSON.stringify(ctx.llm.getRequests()[0])).toContain('You are in a public channel or thread.');
        // Dispatching never moves channel ownership.
        expect(ownerOf(ctx.ownerChannels)).toBe(ctx.owner);
        expect(ctx.evented.getChannels()).toBe(ctx.eventedChannels);
        expect(ownerOf(ctx.eventedChannels)).toBe(ctx.evented);
      } finally {
        await ctx.close();
      }
    }, 20_000);

    it('resumes an approval click on the evented plain agent', async () => {
      const ctx = await setupPlain('approve');
      try {
        const delivery = ctx.sdk.processMessage(ctx.ownerAdapter, 'C2:thread', ctx.messageOn('C2:thread'));
        await vi.waitFor(() => expect(ctx.cardPosted()).toBe(true), { timeout: 5000 });
        expect(ctx.execute).not.toHaveBeenCalled();
        await ctx.clickOn(ctx, 'C2:thread');
        await vi.waitFor(() => expect(ctx.replies()).toBe(1), { timeout: 5000 });
        await delivery;

        expect(ctx.sendToolApproval.evented).toHaveBeenCalledTimes(1);
        expect(ctx.sendToolApproval.owner).not.toHaveBeenCalled();
        expect(ctx.sendMessage.owner).not.toHaveBeenCalled();
        expect(ctx.execute).toHaveBeenCalledTimes(1);
        expect(ctx.llm.getRequests()).toHaveLength(2);
      } finally {
        await ctx.close();
      }
    }, 20_000);

    it('answers the original run from another worker through the persisted pin, whoever clicks', async () => {
      const ctx = await setupPlain('approve');
      try {
        const delivery = ctx.sdk.processMessage(ctx.ownerAdapter, 'C2:thread', ctx.messageOn('C2:thread'));
        await vi.waitFor(() => expect(ctx.cardPosted()).toBe(true), { timeout: 5000 });
        const other = await ctx.startWorker();
        // Bob's context alone would pick the default engine; the saved pin keeps the thread evented.
        await ctx.clickOn(other, 'C2:thread', ctx.author('U2', 'bob'));
        await vi.waitFor(() => expect(ctx.replies() + other.replies()).toBe(1), { timeout: 5000 });
        await delivery;

        expect(other.sendToolApproval.evented).toHaveBeenCalledTimes(1);
        expect(other.sendToolApproval.evented.mock.calls[0]?.[0]).toMatchObject({
          threadId: ctx.eventedThreadId,
          toolCallId: 'approval-1',
          approved: true,
        });
        expect(other.sendToolApproval.owner).not.toHaveBeenCalled();
        expect(ctx.sendToolApproval.evented).not.toHaveBeenCalled();
        expect(ctx.execute).toHaveBeenCalledTimes(1);
        expect(ctx.llm.getRequests()).toHaveLength(2);
      } finally {
        await ctx.close();
      }
    }, 20_000);

    it('leaves the approval answerable when the hook fails on a click', async () => {
      const ctx = await setupPlain('approve');
      try {
        const delivery = ctx.sdk.processMessage(ctx.ownerAdapter, 'C2:thread', ctx.messageOn('C2:thread'));
        await vi.waitFor(() => expect(ctx.cardPosted()).toBe(true), { timeout: 5000 });
        // Worded like a resume error that means "already answered", which must not be read as one.
        ctx.hookFailures.push(new Error('No snapshot found: pin lookup timed out'));
        await ctx.clickOn(ctx, 'C2:thread');
        expect(ctx.sendToolApproval.evented).not.toHaveBeenCalled();
        expect(ctx.sendToolApproval.owner).not.toHaveBeenCalled();
        expect(ctx.execute).not.toHaveBeenCalled();

        await ctx.clickOn(ctx, 'C2:thread');
        await vi.waitFor(() => expect(ctx.replies()).toBe(1), { timeout: 5000 });
        await delivery;
        expect(ctx.sendToolApproval.evented).toHaveBeenCalledTimes(1);
        expect(ctx.execute).toHaveBeenCalledTimes(1);
      } finally {
        await ctx.close();
      }
    }, 20_000);
  });

  it('surfaces hook errors without falling back to the default agent', async () => {
    const error = new Error('engine pin lookup failed');
    const ctx = await setup({
      dispatchAgent: () => {
        throw error;
      },
    });
    const log = vi.spyOn(ctx.channels as any, 'log');
    try {
      await ctx.sdk.processMessage(ctx.adapter, 'C1:thread', ctx.messageOn('C1:thread'));
      await vi.waitFor(
        () =>
          expect(log).toHaveBeenCalledWith('error', 'dispatchAgent hook failed', expect.objectContaining({ error })),
        { timeout: 5000 },
      );
      expect(ctx.sendMessage.durable).not.toHaveBeenCalled();
      expect(ctx.sendMessage.evented).not.toHaveBeenCalled();
      expect(ctx.llm.getRequests()).toHaveLength(0);
    } finally {
      await ctx.close();
    }
  }, 20_000);

  // A binary file behind an authenticated fetch: the path that asks the agent for its workspace.
  const withAttachment = (message: Message, id: string): Message => ({
    ...message,
    attachments: [
      { type: 'file', name: `${id}.zip`, mimeType: 'application/zip', fetchData: async () => Buffer.from(id) },
    ],
  });

  it('uses one selected agent for history, attachments, and execution on a first mention', async () => {
    const ctx = await setup({ dispatchAgent: 'evented-thread' });
    const inbound = withAttachment(ctx.messageOn('C2:thread'), 'inbound');
    ctx.adapter.fetchMessages = async () => ({
      messages: [
        withAttachment(
          {
            ...inbound,
            id: 'prior-1',
            text: 'Earlier question',
            metadata: { dateSent: new Date(Date.now() - 60_000), edited: false },
          },
          'prior',
        ),
      ],
    });
    // Only the selected agent has a writable workspace, so a saved file proves which agent saved it.
    const dir = await mkdtemp(join(tmpdir(), 'channel-dispatch-attachments-'));
    const workspace = {
      evented: vi
        .spyOn(ctx.evented, 'getWorkspace')
        .mockResolvedValue(new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) })),
      durable: vi.spyOn(ctx.durable, 'getWorkspace'),
    };
    const memory = { evented: vi.spyOn(ctx.evented, 'getMemory'), durable: vi.spyOn(ctx.durable, 'getMemory') };
    try {
      await ctx.sdk.processMessage(ctx.adapter, 'C2:thread', inbound);
      await vi.waitFor(() => expect(answers(ctx.adapter)).toBe(1), { timeout: 5000 });

      expect(ctx.hookCalls).toHaveLength(1);
      expect(ctx.sendMessage.evented).toHaveBeenCalledTimes(1);
      expect(ctx.sendMessage.durable).not.toHaveBeenCalled();
      // History rows and both attachments resolved through the selected agent only.
      expect(memory.evented).toHaveBeenCalled();
      expect(workspace.evented).toHaveBeenCalled();
      expect(memory.durable).not.toHaveBeenCalled();
      expect(workspace.durable).not.toHaveBeenCalled();
      const prompt = JSON.stringify(ctx.llm.getRequests().map(request => request.body));
      expect(prompt).toContain('Earlier question');
      // The history row's file and the inbound file were each saved and referenced by path.
      for (const id of ['prior', 'inbound']) {
        const path = prompt.match(
          new RegExp(`${id}\\.zip \\(application/zip\\) — saved in the workspace at ([^\\]\\\\]+)\\]`),
        )?.[1];
        expect(path).toMatch(new RegExp(`^channel-attachments/[0-9a-f]+/${id}\\.zip$`));
        expect((await readFile(join(dir, path!))).toString()).toBe(id);
      }
    } finally {
      await ctx.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('stops a first mention with attachments before history is saved when the hook rejects', async () => {
    const error = new Error('engine pin lookup failed');
    const ctx = await setup({ dispatchAgent: async () => Promise.reject(error) });
    const inbound = withAttachment(ctx.messageOn('C1:thread'), 'inbound');
    ctx.adapter.fetchMessages = async () => ({
      messages: [withAttachment({ ...inbound, id: 'prior-1', text: 'Earlier question' }, 'prior')],
    });
    const persist = vi.spyOn(ctx.channels as any, 'persistThreadHistorySignals');
    const log = vi.spyOn(ctx.channels as any, 'log');
    try {
      await ctx.sdk.processMessage(ctx.adapter, 'C1:thread', inbound);
      await vi.waitFor(
        () =>
          expect(log).toHaveBeenCalledWith('error', 'dispatchAgent hook failed', expect.objectContaining({ error })),
        { timeout: 5000 },
      );
      expect(persist).not.toHaveBeenCalled();
      expect(ctx.sendMessage.durable).not.toHaveBeenCalled();
      expect(ctx.sendMessage.evented).not.toHaveBeenCalled();
      expect(ctx.llm.getRequests()).toHaveLength(0);
    } finally {
      await ctx.close();
    }
  }, 20_000);
});

describe('reaction guidance reaches the model only with the reaction tool', () => {
  async function systemPromptSent(withReactionTools: boolean): Promise<string> {
    const channels = new AgentChannels({ adapters: { slack: createMockAdapter('slack') } });
    let prompt: unknown;
    const agent = new Agent({
      id: `reaction-guidance-${withReactionTools}`,
      name: 'reaction-guidance',
      instructions: 'You are a test agent',
      model: new MockLanguageModelV2({
        doStream: async options => {
          prompt = options.prompt;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } },
            ]),
          };
        },
      }),
      tools: withReactionTools ? { ...(channels.getTools() as Record<string, any>) } : {},
    });
    agent.setChannels(channels);

    const requestContext = new RequestContext();
    requestContext.set('channel', { platform: 'slack', isDM: false });
    const result = await agent.stream('hey team', { requestContext });
    await result.consumeStream();

    return (prompt as Array<{ role: string; content: unknown }>)
      .filter(m => m.role === 'system')
      .map(m => String(m.content))
      .join('\n');
  }

  it('tells the model to react when add_reaction is mounted', async () => {
    expect(await systemPromptSent(true)).toContain('use the `add_reaction` tool');
  });

  it('never mentions add_reaction when the agent lacks it', async () => {
    const system = await systemPromptSent(false);
    expect(system).toContain('You are in a public channel or thread.');
    expect(system).not.toContain('add_reaction');
  });
});

describe('generative UI through the agent loop', () => {
  it('gives the model render_card and posts the card it calls with', async () => {
    const posted: any[] = [];
    // A render context as it lives on the request context: it carries the chat drivers, so it is never a JSON husk.
    const render = {
      platform: 'slack',
      generativeUI: true,
      wrapStream: (stream: unknown) => stream,
      chatThread: {
        post: async (card: unknown) => {
          posted.push(card);
          return { id: 'card-1' };
        },
      },
    };
    const toolNames: string[][] = [];
    let call = 0;
    const agent = new Agent({
      id: 'generative-ui-loop',
      name: 'generative-ui-loop',
      instructions: 'You are a test agent',
      inputProcessors: [new ChatChannelGenerativeUIProcessor()],
      model: new MockLanguageModelV2({
        doStream: async options => {
          toolNames.push((options.tools ?? []).map(t => t.name));
          const first = call++ === 0;
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
              ...(first
                ? [
                    {
                      type: 'tool-call' as const,
                      toolCallId: 'call-1',
                      toolName: 'render_card',
                      input: JSON.stringify({
                        spec: {
                          root: 'card',
                          elements: {
                            card: { type: 'Card', props: { title: 'Deploy' }, children: ['f'] },
                            f: { type: 'Fields', children: ['env'] },
                            env: { type: 'Field', props: { label: 'Env', value: 'beta' } },
                          },
                        },
                      }),
                    },
                    {
                      type: 'finish' as const,
                      finishReason: 'tool-calls' as const,
                      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    },
                  ]
                : [
                    {
                      type: 'finish' as const,
                      finishReason: 'stop' as const,
                      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
                    },
                  ]),
            ]),
          };
        },
      }),
    });

    const requestContext = new RequestContext();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);
    const result = await agent.stream('show the deploy', { requestContext, maxSteps: 3 });
    await result.consumeStream();

    expect(toolNames[0]).toContain('render_card');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: 'card', title: 'Deploy' });
    expect((await result.toolResults)[0]?.payload.result).toEqual({ ok: true, messageId: 'card-1' });
  });
});

describe('reply mode through the agent loop', () => {
  it.each(['slack', 'teams', 'telegram'] as const)(
    'wakes a persisted %s thread while channel initialization is pending',
    async platform => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const threadId = 'woken-thread';
      const resourceId = 'owner';
      const externalThreadId = `${platform}:C1:1700000000.000100`;
      const memoryStore = await storage.getStore('memory');
      await memoryStore!.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: '',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { channel_platform: platform, channel_externalThreadId: externalThreadId },
        },
      });

      let startInit!: () => void;
      const initStarted = new Promise<void>(resolve => (startInit = resolve));
      let releaseInit!: () => void;
      const initGate = new Promise<void>(resolve => (releaseInit = resolve));
      const adapter = createMockAdapter(platform);
      adapter.initialize = async () => {
        startInit();
        await initGate;
      };
      adapter.postMessage = vi.fn(async () => ({ id: 'reply', text: '' }));
      const isSlack = platform === 'slack';
      const model = new MockLanguageModelV2({
        doStream: async ({ tools }) => {
          const reply =
            model.doStreamCalls.length === 1 && isSlack && tools?.some(tool => tool.name === 'reply_in_thread');
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              ...(reply
                ? [
                    {
                      type: 'tool-call' as const,
                      toolCallId: 'reply',
                      toolName: 'reply_in_thread',
                      input: JSON.stringify({ text: 'Woke up' }),
                    },
                  ]
                : []),
              {
                type: 'finish',
                finishReason: reply ? 'tool-calls' : 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]),
          };
        },
      });
      const agent = new Agent({
        id: 'channel-wake',
        name: 'Channel wake',
        instructions: 'Reply to the thread.',
        channels: { adapters: { [platform]: { adapter, replyMode: 'tool', streaming: false } } },
        model,
        memory,
      });
      const channels = agent.getChannels()!;
      const rebuild = channels.buildChannelContextForThread.bind(channels);
      if (isSlack) {
        vi.spyOn(channels, 'buildChannelContextForThread').mockImplementation(id => {
          const render = rebuild(id);
          // Let the real lookup read persisted metadata and reach the readiness check first.
          setImmediate(releaseInit);
          return render;
        });
      }
      const mastra = new Mastra({ agents: { agent }, storage, logger: false });
      const initialization = channels.initialize(mastra);
      try {
        await initStarted;
        expect(channels.sdk).toBeNull();
        const { accepted } = agent.sendSignal(
          { type: 'user-message', contents: 'Wake up' },
          { resourceId, threadId, ifIdle: { behavior: 'wake', streamOptions: { untilIdle: false } } },
        );
        const wake = await accepted;
        if (wake.action !== 'wake') throw new Error(`Expected a wake, got ${wake.action}`);
        await wake.output.consumeStream({
          onError: error => {
            throw error;
          },
        });
        expect(model.doStreamCalls.length).toBeGreaterThan(0);
        const firstTools = model.doStreamCalls[0]?.tools?.map(tool => tool.name) ?? [];
        if (isSlack) {
          expect(firstTools).toContain('reply_in_thread');
          expect(adapter.postMessage).toHaveBeenCalledExactlyOnceWith(externalThreadId, { markdown: 'Woke up' });
        } else {
          expect(channels.sdk).toBeNull();
          expect(firstTools).not.toContain('reply_in_thread');
          expect(adapter.postMessage).not.toHaveBeenCalled();
        }
      } finally {
        releaseInit();
        await initialization;
      }
    },
  );

  /** Slack thread with reply text hidden: only `reply_in_thread` reaches it. */
  async function slackRun(steps: Array<'read' | 'reply' | { text: string }>) {
    const posted: unknown[] = [];
    const adapter = createMockAdapter('slack');
    const channels = new AgentChannels({
      adapters: { slack: { adapter, replyMode: 'tool', streaming: false } as any },
    });
    const chatThread = {
      id: 'slack:C1:1.0',
      adapter,
      post: async (message: unknown) => (posted.push(message), { id: `m-${posted.length}` }),
      startTyping: async () => {},
    };
    const render = (channels as any)._buildRenderContext(chatThread, 'slack', {});
    let call = 0;
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const agent = new Agent({
      id: 'reply-mode-loop',
      name: 'reply-mode-loop',
      instructions: 'You are a test agent',
      tools: {
        read_agent_thread: createTool({
          id: 'read_agent_thread',
          description: 'Read a teammate thread',
          inputSchema: z.object({}),
          execute: async () => ({ status: 'Pablo acked all three tasks' }),
        }),
      },
      model: new MockLanguageModelV2({
        doStream: async () => {
          const step = steps[call++] ?? { text: '' };
          const body =
            step === 'read'
              ? [{ type: 'tool-call' as const, toolCallId: `c${call}`, toolName: 'read_agent_thread', input: '{}' }]
              : step === 'reply'
                ? [
                    {
                      type: 'tool-call' as const,
                      toolCallId: `c${call}`,
                      toolName: 'reply_in_thread',
                      input: JSON.stringify({ text: 'Replied via tool', final: true }),
                    },
                  ]
                : [
                    { type: 'text-start' as const, id: `t${call}` },
                    { type: 'text-delta' as const, id: `t${call}`, delta: step.text },
                    { type: 'text-end' as const, id: `t${call}` },
                  ];
          const done = typeof step === 'object';
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
              ...body,
              { type: 'finish', finishReason: done ? 'stop' : 'tool-calls', usage },
            ]),
          };
        },
      }),
    });
    agent.setChannels(channels);

    const requestContext = new RequestContext();
    requestContext.set('channel', { platform: 'slack', isDM: false });
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);
    const result = await agent.stream('HAS HE', { requestContext, maxSteps: 5 });
    await result.consumeStream();
    return { posted, text: await result.text };
  }

  it('reaches the thread when the model answers in plain text after reading a thread', async () => {
    const { posted, text } = await slackRun(['read', { text: 'Yes — Pablo acked all three tasks.' }]);

    expect(text).toContain('Pablo acked');
    expect(posted).toEqual([{ markdown: 'Yes — Pablo acked all three tasks.' }]);
  });

  it('posts once and ends the turn when the model sends its final reply with the tool', async () => {
    const { posted } = await slackRun(['read', 'reply', { text: 'Relayed.' }]);

    expect(posted).toEqual([{ markdown: 'Replied via tool' }]);
  });
});
