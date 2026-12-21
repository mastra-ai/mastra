import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { CardElement, Message } from 'chat';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Agent, AGENT_RESUME_CLAIM_STALE_MS } from '../../agent';
import { createDurableAgent, createEventedAgent, EventedAgent } from '../../agent/durable';
import { DurableStepIds } from '../../agent/durable/constants';
import { globalRunRegistry } from '../../agent/durable/run-registry';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { ConsoleLogger } from '../../logger';
import { useLoopScenarioAimock } from '../../loop/test-utils/aimock/aimock-scenario';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import type { UpdateWorkflowStateOptions } from '../../storage/types';
import { createTool } from '../../tools';
import { LocalFilesystem, Workspace } from '../../workspace';
import { AgentChannels } from '../agent-channels';
import { getChannelRun } from '../channel-run';
import { ChannelSessionRejectedError } from '../errors';
import { toolResumeButton } from '../formatting';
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

describe.each(['plain', 'durable', 'evented'] as const)('%s paused tool cards', engine => {
  const getLLM = useLoopScenarioAimock();

  const alice = { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false };
  const bob = { userId: 'U2', userName: 'bob', fullName: 'Bob', isBot: false, isMe: false };

  /** A card of buttons that resume `toolCallId` with each action. */
  const card = (toolCallId: string, actions: string[]): CardElement => ({
    type: 'card',
    title: actions.join('/'),
    children: [
      {
        type: 'actions',
        children: actions.map(action => toolResumeButton({ toolCallId, action, label: action })),
      },
    ],
  });

  /**
   * A channel agent whose `stepper` tool shows a next/stop card, then a done/stop
   * card on `next`, and returns `'finished'` on `done` or `'stopped'` on `stop`.
   */
  async function setup(
    options: {
      toolApprovers?: 'requester' | 'anyone';
      resolveResourceId?: boolean | 'throws-for-bob' | 'refuses-bob';
      twin?: boolean;
      toolDisplay?: 'hidden';
      holdNext?: boolean;
      /** Show the same next/stop card at every pause, rather than done/stop after `next`. */
      sameCard?: boolean;
      /** Resolve alice's resource ID only once `releaseResolve()` runs, for her clicks after `holdResolve()`. */
      heldResolve?: boolean;
      /** Messages already in the platform thread when the agent is first mentioned. */
      history?: Message[];
    } = {},
  ) {
    // Durable run IDs bypass Mastra.generateId; see the inbound execution cases above.
    const realCrypto = await vi.importActual<typeof import('node:crypto')>('node:crypto');
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(realCrypto.randomUUID);
    const toolCallId = `call-${randomUUID().slice(0, 8)}`;
    let resolveHold: Promise<void> | undefined;
    let releaseResolve = () => {};
    let resolveEntered = () => {};
    /** Hold alice's next resource ID resolution; resolves once a click is waiting on it. */
    const holdResolve = () => {
      resolveHold = new Promise<void>(resolve => {
        releaseResolve = () => {
          resolveHold = undefined;
          resolve();
        };
      });
      return new Promise<void>(resolve => (resolveEntered = resolve));
    };
    const llm = getLLM();
    const toolCalls = [{ id: toolCallId, name: 'stepper', arguments: {} }];
    // A second paused call keeps the run waiting once the first is answered.
    if (options.twin) toolCalls.push({ id: `${toolCallId}-b`, name: 'stepper', arguments: {} });
    llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls });
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'All done' });

    const storage = new InMemoryStore();
    const adapter = createMockAdapter('slack');
    adapter.userName = 'TestBot';
    adapter.isDM = () => false;
    adapter.fetchMessages = async () => ({ messages: options.history ?? [] });
    let posted = 0;
    adapter.postMessage = vi.fn(async () => ({ id: `post-${++posted}`, text: '' }));
    adapter.editMessage = vi.fn(async () => {});
    const threadId = `thread-${engine}-${randomUUID()}`;
    const config = {
      adapters: {
        slack: { adapter, streaming: false, toolApprovers: options.toolApprovers, toolDisplay: options.toolDisplay },
      },
      resolveThreadId: () => threadId,
      ...(options.resolveResourceId || options.heldResolve
        ? {
            resolveResourceId: ({ message }: { message: Message }) => {
              if (resolveHold && message.author.userId === alice.userId) {
                resolveEntered();
                return resolveHold.then(() => `team:${message.author.userId}`);
              }
              if (options.resolveResourceId === 'throws-for-bob' && message.author.userId === bob.userId) {
                throw new Error('directory is down');
              }
              if (options.resolveResourceId === 'refuses-bob' && message.author.userId === bob.userId) {
                throw new ChannelSessionRejectedError('bob may not act here');
              }
              return `team:${message.author.userId}`;
            },
          }
        : {}),
    };

    const seen: Array<{ action?: string; actor?: string; actorResourceId?: string }> = [];
    /** What a resumed call reads back: the step its last suspend saved, and the conversation's resource. */
    const resumes: Array<{ step?: string; resourceId?: string }> = [];
    let releaseNext = () => {};
    /** Hold the tool after a `next` click, until `releaseNext()`, before it shows the next step. */
    const holdNext = new Promise<void>(resolve => (releaseNext = resolve));
    const stepper = createTool({
      id: 'stepper',
      description: 'Walk the user through two steps',
      inputSchema: z.object({}),
      resumeSchema: z.object({ action: z.string() }),
      execute: async (_input, context) => {
        const run = getChannelRun(context.requestContext);
        const action = (context.agent?.resumeData as { action?: string } | undefined)?.action;
        seen.push({ action, actor: run?.actor?.userId, actorResourceId: run?.actorResourceId });
        if (action) {
          const step = (context.agent?.suspendPayload as { step?: string } | undefined)?.step;
          resumes.push({ step, resourceId: context.agent?.resourceId });
        }
        const id = context.agent!.toolCallId;
        if (action === 'done') return 'finished';
        if (action === 'stop') return 'stopped';
        if (action === 'next' && options.holdNext) await holdNext;
        await context.agent!.suspend({
          channelCard: card(id, action === 'next' && !options.sameCard ? ['done', 'stop'] : ['next', 'stop']),
          step: action ?? 'start',
        });
      },
    });
    const inner = new Agent({
      id: `cards-${randomUUID()}`,
      name: 'TestBot',
      instructions: 'Use the stepper.',
      model: createOpenAI({ baseURL: `${llm.url}/v1`, apiKey: 'test' }).chat('gpt-4o'),
      memory: new MockMemory({ storage }),
      tools: { stepper },
    });
    const agent =
      engine === 'plain'
        ? inner
        : engine === 'durable'
          ? createDurableAgent({ agent: inner })
          : createEventedAgent({ agent: inner });
    let channels = new AgentChannels(config);
    agent.setChannels(channels);
    const mastra = new Mastra({ logger: false, storage, agents: { agent } });
    await mastra.startWorkers();
    await channels.initialize(mastra);
    let beforeResume: (() => Promise<void>) | undefined;
    const realResumeStream = agent.resumeStream.bind(agent) as (...args: unknown[]) => unknown;
    const resumeStream = vi.spyOn(agent, 'resumeStream').mockImplementation((async (...args: unknown[]) => {
      const hook = beforeResume;
      beforeResume = undefined;
      await hook?.();
      return realResumeStream(...args);
    }) as never);
    /** Run `hook` when the next resume reaches the agent, before the agent takes it. */
    const onNextResume = (hook: () => Promise<void>) => {
      beforeResume = hook;
    };
    const workflowsStore = (await storage.getStore('workflows'))!;
    const realUpdateWorkflowState = workflowsStore.updateWorkflowState.bind(workflowsStore);
    let beforeClaim: ((opts: UpdateWorkflowStateOptions) => Promise<void>) | undefined;
    let failHandBack = false;
    vi.spyOn(workflowsStore, 'updateWorkflowState').mockImplementation(async args => {
      if (beforeClaim && args.opts.resumeClaimIntent) {
        const hook = beforeClaim;
        beforeClaim = undefined;
        await hook(args.opts);
      }
      if (failHandBack && args.opts.status === 'suspended' && args.opts.expectedStatus === 'pending') {
        failHandBack = false;
        throw new Error('The worker stopped');
      }
      return realUpdateWorkflowState(args);
    });
    /** Run `hook` with the next plain-agent resume claim's write, after the agent's checks and before it lands. */
    const onNextClaim = (hook: (opts: UpdateWorkflowStateOptions) => Promise<void>) => {
      beforeClaim = hook;
    };
    /** Make the next claim hand-back fail, as when the worker that holds the claim stops. */
    const failNextHandBack = () => {
      failHandBack = true;
    };
    const approveToolCall = vi.spyOn(agent, 'approveToolCall');

    const inbound: Message = {
      id: 'inbound-1',
      threadId: 'C1:thread',
      text: '@TestBot walk me through it',
      formatted: { type: 'root', children: [] },
      raw: {},
      attachments: [],
      author: alice,
      metadata: { dateSent: new Date(), edited: false },
    };
    const sdk = () =>
      channels.sdk as unknown as {
        processMessage(adapter: unknown, threadId: string, message: Message): Promise<void>;
        processAction(event: unknown): Promise<void>;
      };
    const delivery = sdk().processMessage(adapter, inbound.threadId, inbound);
    const cards = () =>
      [...adapter.postMessage.mock.calls, ...adapter.editMessage.mock.calls].map(call => JSON.stringify(call));
    /** Every id `action`'s button for call `id` was posted with, oldest first: one per pause. */
    const buttonIds = (action: string, id = toolCallId) => [
      ...new Set(
        cards().flatMap(call =>
          [...call.matchAll(new RegExp(`(resume:${id}:${action}\\.[A-Za-z0-9_-]{4})`, 'g'))].map(m => m[1]!),
        ),
      ),
    ];
    /** The id `action`'s button for call `id` was last posted with. */
    const buttonId = (action: string, id = toolCallId) => buttonIds(action, id).at(-1)!;
    /** The message that shows the card with `action`'s button. */
    const cardMessage = async (action: string, id = toolCallId) => {
      const posted = `resume:${id}:${action}.`;
      await vi.waitFor(() => expect(cards().join()).toContain(posted), { timeout: 5000 });
      const edit = adapter.editMessage.mock.calls.find((call: unknown[]) => JSON.stringify(call).includes(posted));
      if (edit) return edit[1] as string;
      const postIndex = adapter.postMessage.mock.calls.findIndex((call: unknown[]) =>
        JSON.stringify(call).includes(posted),
      );
      return `post-${postIndex + 1}`;
    };
    const click = (action: string, messageId: string, user = alice, actionId = buttonId(action)) =>
      sdk().processAction({
        actionId,
        adapter,
        messageId,
        threadId: inbound.threadId,
        thread: { id: inbound.threadId, channelId: 'C1', isDM: false },
        user,
        raw: {},
      });
    const restart = async () => {
      await channels.close();
      channels = new AgentChannels(config);
      agent.setChannels(channels);
      await channels.initialize(mastra);
    };
    const instances = new Set<AgentChannels>();
    /**
     * Start a second instance, as another replica would run, and send clicks to it.
     * Returns a function that sends clicks back to the first one, which keeps the
     * cards it showed.
     */
    const otherInstance = async () => {
      const first = channels;
      instances.add(first);
      channels = new AgentChannels(config);
      agent.setChannels(channels);
      await channels.initialize(mastra);
      instances.add(channels);
      return () => {
        channels = first;
      };
    };
    const cleanup = async () => {
      // A durable or evented run still parked on its card keeps the inbound stream open.
      await Promise.race([delivery.catch(() => {}), settle()]);
      instances.add(channels);
      for (const instance of instances) await instance.close();
      await mastra.stopWorkers();
    };
    /** The button actions on each version of message `messageId`, oldest first. */
    const versions = (messageId: string) =>
      adapter.editMessage.mock.calls
        .filter((call: unknown[]) => call[1] === messageId)
        .map((call: unknown[]) =>
          [...JSON.stringify(call[2]).matchAll(/resume:[^"]*:([a-z]+)\.[A-Za-z0-9_-]{4}"/g)].map(m => m[1]),
        );
    /** The run's stored snapshot, as the click's resume would claim it. */
    const storedRun = async () => {
      const runId = (resumeStream.mock.calls[0]?.[1] as { runId: string } | undefined)?.runId;
      const workflows = await storage.getStore('workflows');
      return workflows!.loadWorkflowSnapshot({
        workflowName: engine === 'plain' ? 'agentic-loop' : DurableStepIds.AGENTIC_LOOP,
        runId: runId!,
      });
    };
    /** Give the stored run's current suspension `timestamp`, as when two pauses land in one millisecond. */
    const stampStoredRun = async (timestamp: number) => {
      const workflows = (await storage.getStore('workflows'))!;
      const runId = (resumeStream.mock.calls[0]?.[1] as { runId: string }).runId;
      const workflowName = engine === 'plain' ? 'agentic-loop' : DurableStepIds.AGENTIC_LOOP;
      const snapshot = (await workflows.loadWorkflowSnapshot({ workflowName, runId }))!;
      await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: { ...snapshot, timestamp } });
    };
    return {
      agent,
      storedRun,
      stampStoredRun,
      workflowsStore,
      channels: () => channels,
      approveToolCall,
      llm,
      adapter,
      seen,
      resumes,
      resumeStream,
      onNextResume,
      onNextClaim,
      failNextHandBack,
      cardMessage,
      buttonId,
      buttonIds,
      click,
      restart,
      otherInstance,
      cleanup,
      versions,
      releaseNext,
      holdResolve,
      releaseResolve: () => releaseResolve(),
      toolCallId,
      threadId,
    };
  }

  /** Lets an ignored click's resume, if one slipped through, reach the agent. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 100));

  it('moves the card along on each click by the user who asked, then finishes with the tool result', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      expect(t.seen).toEqual([{ action: undefined, actor: 'U1', actorResourceId: 'slack:U1' }]);

      await t.click('next', first);
      // The resumed call suspends again; its new card replaces the clicked one.
      expect(await t.cardMessage('done')).toBe(first);
      expect(t.seen[1]).toEqual({ action: 'next', actor: 'U1', actorResourceId: 'slack:U1' });

      await t.click('done', first);
      await vi.waitFor(() => expect(JSON.stringify(t.adapter.postMessage.mock.calls)).toContain('All done'), {
        timeout: 5000,
      });
      expect(t.seen[2]).toMatchObject({ action: 'done', actor: 'U1' });
      // A tool keeps its own state across steps in its suspend payload.
      expect(t.resumes).toEqual([
        { step: 'start', resourceId: 'slack:U1' },
        { step: 'next', resourceId: 'slack:U1' },
      ]);
      expect(JSON.stringify(t.llm.getRequests().at(-1)?.body)).toContain('finished');
      expect(t.resumeStream).toHaveBeenCalledTimes(2);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it("ignores a click from another user when toolApprovers is 'requester'", async () => {
    const t = await setup({ toolApprovers: 'requester' });
    try {
      const first = await t.cardMessage('next');
      await t.click('stop', first, bob);
      await settle();
      expect(t.resumeStream).not.toHaveBeenCalled();
      expect(t.seen).toHaveLength(1);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it.each([
    ['by default', undefined],
    ["with toolApprovers 'anyone'", 'anyone' as const],
  ])(
    "takes another user's click %s",
    async (_, toolApprovers) => {
      const t = await setup({ toolApprovers });
      try {
        const first = await t.cardMessage('next');
        await t.click('stop', first, bob);
        await vi.waitFor(() => expect(JSON.stringify(t.adapter.postMessage.mock.calls)).toContain('All done'), {
          timeout: 5000,
        });
        expect(t.seen[1]).toEqual({ action: 'stop', actor: 'U2', actorResourceId: 'slack:U2' });
        expect(JSON.stringify(t.llm.getRequests().at(-1)?.body)).toContain('stopped');
      } finally {
        await t.cleanup();
      }
    },
    20_000,
  );

  it('ignores a second click on the card while the first is being answered', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      await Promise.all([t.click('next', first), t.click('stop', first)]);
      await t.cardMessage('done');
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a click on the card once the call finished', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      await t.click('stop', first);
      await vi.waitFor(() => expect(JSON.stringify(t.adapter.postMessage.mock.calls)).toContain('All done'), {
        timeout: 5000,
      });
      await t.click('next', first);
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'stop']);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a click on a card whose call was answered elsewhere while the run waits on another', async () => {
    const t = await setup({ twin: true });
    try {
      const first = await t.cardMessage('next');
      await vi.waitFor(async () => {
        const { runs } = await t.agent.listSuspendedRuns({ threadId: t.threadId });
        expect(runs[0]?.toolCalls).toHaveLength(2);
      });
      // Answer the first call outside this channels instance, so its record of the card stays.
      const { runs } = await t.agent.listSuspendedRuns({ threadId: t.threadId });
      const memory = { thread: t.threadId, resource: 'slack:U1' };
      const answered = await t.agent.resumeStream(
        { action: 'stop' },
        { runId: runs[0]!.runId, toolCallId: t.toolCallId, memory },
      );
      await answered.consumeStream();
      t.resumeStream.mockClear();

      await t.click('next', first);
      await settle();
      expect(t.resumeStream).not.toHaveBeenCalled();
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it("applies resolveResourceId to the clicker's resource ID", async () => {
    const t = await setup({ resolveResourceId: true, toolApprovers: 'anyone' });
    try {
      const first = await t.cardMessage('next');
      // The inbound message created the thread, so the hook ran for its author.
      expect(t.seen[0]).toMatchObject({ actor: 'U1', actorResourceId: 'team:U1' });
      await t.click('next', first, bob);
      await t.cardMessage('done');
      expect(t.seen[1]).toEqual({ action: 'next', actor: 'U2', actorResourceId: 'team:U2' });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a late click on the previous step once the next step shows', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      await t.click('next', first);
      await t.cardMessage('done');
      // A double click landing after the card moved on, or a forged action.
      await t.click('next', first);
      // A current action, but on another (older) message for this call.
      await t.click('done', 'post-older');
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it("ignores a late click on the previous pause's card when the next pause's card looks the same", async () => {
    const t = await setup({ sameCard: true });
    try {
      const first = await t.cardMessage('next');
      const [firstNext, firstStop] = [t.buttonId('next'), t.buttonId('stop')];
      await t.click('next', first);
      await vi.waitFor(() => expect(t.buttonIds('next')).toHaveLength(2), { timeout: 5000 });
      // Same card, same message: only the buttons' tags tell the pauses apart.
      await t.click('next', first, alice, firstNext);
      await t.click('stop', first, alice, firstStop);
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);
      await t.restart();
      await t.click('stop', first, alice, firstStop);
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);
      await t.click('stop', first);
      await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'stop']));
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a late click on an instance that still shows the previous pause, once another instance moved the tool on', async () => {
    const t = await setup({ sameCard: true });
    try {
      const first = await t.cardMessage('next');
      const firstStop = t.buttonId('stop');
      // Another replica takes the click; this one still has the first pause's card.
      const backToFirst = await t.otherInstance();
      await t.click('next', first);
      await vi.waitFor(() => expect(t.buttonIds('next')).toHaveLength(2), { timeout: 5000 });
      backToFirst();
      await t.click('stop', first, alice, firstStop);
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('takes a click on the current pause on an instance that still shows the previous one', async () => {
    const t = await setup({ sameCard: true });
    try {
      const first = await t.cardMessage('next');
      const backToFirst = await t.otherInstance();
      await t.click('next', first);
      await vi.waitFor(() => expect(t.buttonIds('stop')).toHaveLength(2), { timeout: 5000 });
      // The click on the second pause's card reaches the replica that showed the first.
      backToFirst();
      await t.click('stop', first);
      await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'stop']), {
        timeout: 5000,
      });
      expect(t.resumeStream).toHaveBeenCalledTimes(2);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a click whose pause another instance answered, and the tool paused again, while the click was checked', async () => {
    const t = await setup({ sameCard: true, heldResolve: true, toolApprovers: 'anyone' });
    try {
      const first = await t.cardMessage('next');
      const firstStop = t.buttonId('stop');
      // This click passes the stored-pause check, then waits on resolving the clicker.
      const waiting = t.holdResolve();
      const late = t.click('stop', first, alice, firstStop);
      await waiting;
      // Meanwhile another replica answers the same pause and the tool pauses again.
      const backToFirst = await t.otherInstance();
      await t.click('next', first, bob);
      await vi.waitFor(() => expect(t.buttonIds('stop')).toHaveLength(2), { timeout: 5000 });
      backToFirst();
      t.releaseResolve();
      await late;
      await settle();
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
      // Alice's click either stops at the channel, or reaches the agent and is refused there.
      for (const { value } of t.resumeStream.mock.results.slice(1)) {
        await expect(value).rejects.toMatchObject({ id: 'AGENT_RESUME_SUSPENSION_CHANGED' });
      }
      // The card shows the second pause's buttons, even if alice's click took them off after bob's showed them.
      const lastEdit = t.adapter.editMessage.mock.calls.filter((call: unknown[]) => call[1] === first).at(-1);
      expect(JSON.stringify(lastEdit)).toContain(t.buttonId('stop'));
    } finally {
      t.releaseResolve();
      await t.cleanup();
    }
  }, 20_000);

  it.each(['warm', 'cold'] as const)(
    'ignores a click whose pause another instance answered, and the tool paused again, after the click was checked and before the resume took the pause (%s worker)',
    async worker => {
      const t = await setup({ sameCard: true, toolApprovers: 'anyone' });
      try {
        const first = await t.cardMessage('next');
        const firstStop = t.buttonId('stop');
        let pausedAgain: string | undefined;
        // Alice's click passes every check; just before the agent takes the pause,
        // another replica answers it and the tool pauses again with a lookalike card.
        t.onNextResume(async () => {
          const backToFirst = await t.otherInstance();
          await t.click('next', first, bob);
          await vi.waitFor(() => expect(t.buttonIds('stop')).toHaveLength(2), { timeout: 5000 });
          backToFirst();
          // A worker that holds nothing of the run in memory takes alice's resume.
          if (worker === 'cold') globalRunRegistry.clear();
          await vi.waitFor(async () => expect((await t.storedRun())?.status).toBe('suspended'), { timeout: 5000 });
          pausedAgain = JSON.stringify(await t.storedRun());
        });
        await t.click('stop', first, alice, firstStop);
        await settle();
        expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
        // Refused before taking the run: the second pause is stored exactly as the tool left it.
        expect(JSON.stringify(await t.storedRun())).toBe(pausedAgain);
        // The card shows the second pause's buttons again, and they still work.
        const secondStop = t.buttonId('stop');
        expect(secondStop).not.toBe(firstStop);
        await vi.waitFor(() => expect(JSON.stringify(t.adapter.editMessage.mock.calls.at(-1))).toContain(secondStop), {
          timeout: 5000,
        });
        await t.click('stop', first, alice, secondStop);
        await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'stop']), {
          timeout: 5000,
        });
      } finally {
        await t.cleanup();
      }
    },
    20_000,
  );

  it('lets an ordinary resume answer a call that a click paused again', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      await t.click('next', first);
      await t.cardMessage('done');
      const { runId, memory } = t.resumeStream.mock.calls[0]![1] as { runId: string; memory: unknown };
      const resumed = await t.agent.resumeStream({ action: 'done' }, {
        runId,
        toolCallId: t.toolCallId,
        memory,
      } as never);
      await resumed.consumeStream();
      await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'done']), {
        timeout: 5000,
      });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it("keeps a sibling call's buttons when the run starts resuming its other call while the click is checked", async () => {
    const t = await setup({ twin: true, holdNext: true, heldResolve: true, toolApprovers: 'anyone' });
    const other = `${t.toolCallId}-b`;
    const stopOther = () => t.click('stop', second, alice, t.buttonId('stop', other));
    let second = '';
    try {
      const first = await t.cardMessage('next');
      second = await t.cardMessage('next', other);
      // Alice's click on the second call finds it paused, then waits on resolving her.
      const waiting = t.holdResolve();
      const raced = stopOther();
      await waiting;
      // Meanwhile bob's click on the first call starts resuming the run.
      const clicked = t.click('next', first, bob);
      await vi.waitFor(() => expect(t.seen).toHaveLength(3));
      t.releaseResolve();
      if (engine === 'plain') {
        // The plain agent refuses a resume while another runs: the second call stays paused, with its buttons.
        await raced;
        expect(t.versions(second).at(-1)).toEqual(['next', 'stop']);
        t.releaseNext();
        await clicked;
        await stopOther();
      } else {
        // Durable agents run it once the running resume pauses again.
        t.releaseNext();
        await raced;
        await clicked;
      }
      await vi.waitFor(() => expect(t.seen.filter(entry => entry.action === 'stop')).toHaveLength(1), {
        timeout: 5000,
      });
    } finally {
      t.releaseResolve();
      t.releaseNext();
      await t.cleanup();
    }
  }, 20_000);

  /** Bob answers the first pause on another instance; returns once the tool paused again. */
  const answerOnOtherInstance = async (t: Awaited<ReturnType<typeof setup>>, first: string) => {
    const backToFirst = await t.otherInstance();
    await t.click('next', first, bob);
    await vi.waitFor(() => expect(t.buttonIds('stop')).toHaveLength(2), { timeout: 5000 });
    backToFirst();
    await vi.waitFor(async () => expect((await t.storedRun())?.status).toBe('suspended'), { timeout: 5000 });
  };

  (engine === 'plain' ? it : it.skip).each(['a later', 'the same'])(
    "shows the current card when another instance moves the pause on, stamped %s millisecond, after the agent checked the click and before the agent's claim lands",
    async when => {
      const t = await setup({ sameCard: true, toolApprovers: 'anyone' });
      try {
        const first = await t.cardMessage('next');
        const firstStop = t.buttonId('stop');
        t.onNextClaim(async () => {
          const firstPausedAt = (await t.storedRun())!.timestamp;
          await answerOnOtherInstance(t, first);
          if (when === 'the same') await t.stampStoredRun(firstPausedAt);
        });
        await t.click('stop', first, alice, firstStop);
        await settle();
        expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
        // The card shows the second pause's buttons, not the clicked card's.
        const secondStop = t.buttonId('stop');
        expect(secondStop).not.toBe(firstStop);
        const lastEdit = JSON.stringify(t.adapter.editMessage.mock.calls.filter(call => call[1] === first).at(-1));
        expect(lastEdit).toContain(secondStop);
        expect(lastEdit).not.toContain(firstStop);
        await t.click('stop', first, alice, secondStop);
        await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'stop']), {
          timeout: 5000,
        });
      } finally {
        await t.cleanup();
      }
    },
    20_000,
  );

  (engine === 'plain' ? it : it.skip).each(['a later', 'the same'])(
    "doesn't recover a click whose claim landed on a later pause, stamped %s millisecond, after the worker holding it stopped",
    async when => {
      const t = await setup({ sameCard: true, toolApprovers: 'anyone' });
      try {
        const first = await t.cardMessage('next');
        const firstStop = t.buttonId('stop');
        t.onNextClaim(async opts => {
          const firstPausedAt = (await t.storedRun())!.timestamp;
          await answerOnOtherInstance(t, first);
          if (when === 'the same') await t.stampStoredRun(firstPausedAt);
          // Alice's claim lands on the second pause, and her worker stops before handing it back.
          const claimedAt = Date.now() - AGENT_RESUME_CLAIM_STALE_MS - 1_000;
          opts.resumeClaimedAt = claimedAt;
          opts.resumeClaimIntent!.claimedAt = claimedAt;
          t.failNextHandBack();
        });
        await t.click('stop', first, alice, firstStop);
        await settle();
        expect((await t.storedRun())?.status).toBe('pending');
        // Another worker finds the abandoned claim, but it answers a pause alice never clicked.
        const { runId, memory } = t.resumeStream.mock.calls[0]![1] as { runId: string; memory: unknown };
        await expect(t.agent.recoverResume({ runId, memory } as never)).rejects.toMatchObject({
          id: 'AGENT_RESUME_NOTHING_TO_RECOVER',
        });
        await settle();
        expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
      } finally {
        await t.cleanup();
      }
    },
    20_000,
  );

  (engine === 'plain' ? it : it.skip)(
    "refuses a click on storage that can't update runs atomically, and still lets an ordinary resume answer the call",
    async () => {
      const t = await setup({ toolApprovers: 'anyone' });
      try {
        vi.spyOn(t.workflowsStore, 'supportsConcurrentUpdates').mockReturnValue(false);
        const first = await t.cardMessage('next');
        await t.click('next', first, alice);
        await settle();
        // The tool didn't run, the card keeps its buttons, and the thread hears why.
        expect(t.seen.map(entry => entry.action)).toEqual([undefined]);
        expect(t.versions(first).at(-1)).toEqual(['next', 'stop']);
        expect(JSON.stringify(t.adapter.postMessage.mock.calls.at(-1))).toContain(
          'does not support concurrent updates',
        );
        const { runId, memory } = t.resumeStream.mock.calls[0]![1] as { runId: string; memory: unknown };
        const resumed = await t.agent.resumeStream({ action: 'next' }, {
          runId,
          toolCallId: t.toolCallId,
          memory,
        } as never);
        await resumed.consumeStream();
        await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']), {
          timeout: 5000,
        });
      } finally {
        await t.cleanup();
      }
    },
    20_000,
  );

  it('takes a click on a card another instance posted again after editing it failed', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      const backToFirst = await t.otherInstance();
      // The replica can't edit the card into the next step, so it posts the next step as a new message.
      const edit = t.adapter.editMessage.getMockImplementation();
      t.adapter.editMessage.mockImplementation(async (...args: unknown[]) => {
        if (JSON.stringify(args[2]).includes(`resume:${t.toolCallId}:done.`)) throw new Error('message too old');
        return edit?.(...(args as []));
      });
      await t.click('next', first);
      const reposted = await vi.waitFor(
        () => {
          const index = t.adapter.postMessage.mock.calls.findIndex((call: unknown[]) =>
            JSON.stringify(call).includes(`resume:${t.toolCallId}:done.`),
          );
          expect(index).toBeGreaterThanOrEqual(0);
          return `post-${index + 1}`;
        },
        { timeout: 5000 },
      );
      expect(reposted).not.toBe(first);
      // The click on the new message reaches the instance whose record still names the first message.
      backToFirst();
      await t.click('done', reposted);
      await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'done']), {
        timeout: 5000,
      });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('after a restart, takes the buttons off a card while its click is answered', async () => {
    const t = await setup({ holdNext: true });
    try {
      const first = await t.cardMessage('next');
      await t.restart();
      const clicking = t.click('next', first);
      await vi.waitFor(() => expect(t.versions(first).at(-1)).toEqual([]), { timeout: 5000 });
      t.releaseNext();
      await clicking;
      expect(await t.cardMessage('done')).toBe(first);
      expect(t.versions(first).at(-1)).toEqual(['done', 'stop']);
    } finally {
      t.releaseNext();
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a click that lands after the first was taken, while the tool is still answering it', async () => {
    const t = await setup({ holdNext: true });
    try {
      const first = await t.cardMessage('next');
      // The click lasts until the tool pauses again, so serverless runtimes keep the resumed run alive.
      let clickSettled = false;
      const clicked = t.click('next', first).finally(() => (clickSettled = true));
      await vi.waitFor(() => expect(t.seen).toHaveLength(2));
      await t.click('stop', first);
      await settle();
      expect(clickSettled).toBe(false);
      t.releaseNext();
      await clicked;
      await t.cardMessage('done');
      expect(t.resumeStream).toHaveBeenCalledTimes(1);
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
    } finally {
      t.releaseNext();
      await t.cleanup();
    }
  }, 20_000);

  it('takes the buttons off a clicked card, and leaves none once the call finished', async () => {
    const t = await setup({ toolDisplay: 'hidden' });
    try {
      const first = await t.cardMessage('next');
      await t.click('next', first);
      await t.cardMessage('done');
      await t.click('done', first);
      await vi.waitFor(() => expect(JSON.stringify(t.adapter.postMessage.mock.calls)).toContain('All done'), {
        timeout: 5000,
      });
      // Clicked: no buttons; the next step: done/stop; clicked again: no buttons. Nothing reopens it.
      expect(t.versions(first)).toEqual([[], ['done', 'stop'], []]);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('never leaves a call stuck when its card is clicked while the run resumes its other call', async () => {
    const t = await setup({ twin: true, holdNext: true, toolApprovers: 'anyone' });
    const other = `${t.toolCallId}-b`;
    const stopOther = (messageId: string) => t.click('stop', messageId, alice, t.buttonId('stop', other));
    try {
      const first = await t.cardMessage('next');
      const second = await t.cardMessage('next', other);
      const clicked = t.click('next', first);
      await vi.waitFor(() => expect(t.seen).toHaveLength(3));
      // The second resume waits for the running one on every engine. A refused
      // resume is covered by the busy-resume test below.
      const raced = stopOther(second);
      await settle();
      t.releaseNext();
      await raced;
      await clicked;
      await t.cardMessage('done');
      await settle();
      expect(t.seen.filter(entry => entry.action === 'stop')).toHaveLength(1);
    } finally {
      t.releaseNext();
      await t.cleanup();
    }
  }, 20_000);

  it('ignores an approve click forged onto a paused tool card, and a resume click on an approval card', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      await t.click('next', first, alice, `tool_approve:${t.toolCallId}`);
      const records = (t.channels() as any).pendingApprovalCards as Map<string, { card?: unknown }>;
      const { card: _card, ...approvalRecord } = records.get(t.toolCallId)!;
      records.set(t.toolCallId, approvalRecord);
      await t.click('next', first);
      await settle();
      expect(t.approveToolCall).not.toHaveBeenCalled();
      expect(t.resumeStream).not.toHaveBeenCalled();
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  const resumeError = (id: string) =>
    new MastraError({ id, domain: ErrorDomain.AGENT, category: ErrorCategory.USER, text: id });
  /** Versions of the card message after the paused card replaced the running tool card. */
  const afterShown = (t: { versions: (id: string) => string[][] }, messageId: string) => t.versions(messageId).slice(1);

  it('gives the card its buttons back when the run is busy resuming another call', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      t.resumeStream.mockRejectedValueOnce(resumeError('AGENT_RESUME_ALREADY_CLAIMED'));
      await t.click('next', first);
      expect(afterShown(t, first)).toEqual([[], ['next', 'stop']]);

      await t.click('next', first);
      await t.cardMessage('done');
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('leaves a newer card alone when the click it took fails', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      const records = (t.channels() as any).pendingApprovalCards as Map<string, { card?: CardElement }>;
      const newer = card(t.toolCallId, ['done', 'stop']);
      t.resumeStream.mockImplementationOnce(async () => {
        // The tool showed its next card before this resume reported being refused.
        records.set(t.toolCallId, { ...records.get(t.toolCallId)!, card: newer });
        throw resumeError('AGENT_RESUME_ALREADY_CLAIMED');
      });
      await t.click('next', first);
      expect(records.get(t.toolCallId)?.card).toBe(newer);
      expect(afterShown(t, first)).toEqual([[]]);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('keeps a newer card when the click it took turns out to be stale', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      const records = (t.channels() as any).pendingApprovalCards as Map<string, { card?: CardElement }>;
      const newer = card(t.toolCallId, ['done', 'stop']);
      t.resumeStream.mockImplementationOnce(async () => {
        records.set(t.toolCallId, { ...records.get(t.toolCallId)!, card: newer });
        throw resumeError('AGENT_RESUME_RUN_FINISHED');
      });
      await t.click('next', first);
      expect(records.get(t.toolCallId)?.card).toBe(newer);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('forgets a card whose call turns out to be answered', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      t.resumeStream.mockRejectedValueOnce(resumeError('AGENT_RESUME_RUN_FINISHED'));
      await t.click('next', first);
      expect(((t.channels() as any).pendingApprovalCards as Map<string, unknown>).has(t.toolCallId)).toBe(false);
      expect(afterShown(t, first)).toEqual([[]]);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a click whose card changed while the click was being checked', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      const records = (t.channels() as any).pendingApprovalCards as Map<string, { card?: CardElement }>;
      const listSuspendedRuns = t.agent.listSuspendedRuns.bind(t.agent);
      vi.spyOn(t.agent, 'listSuspendedRuns').mockImplementationOnce(async args => {
        records.set(t.toolCallId, { ...records.get(t.toolCallId)!, card: card(t.toolCallId, ['next', 'stop']) });
        return listSuspendedRuns(args);
      });
      await t.click('next', first);
      await settle();
      expect(t.resumeStream).not.toHaveBeenCalled();
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('gives the card its buttons back when resuming fails, so the user can click again', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      t.resumeStream.mockRejectedValueOnce(new Error('storage hiccup'));
      await t.click('next', first);
      expect(t.versions(first).at(-1)).toEqual(['next', 'stop']);
      expect(JSON.stringify(t.adapter.postMessage.mock.calls)).toContain('storage hiccup');

      await t.click('next', first);
      await t.cardMessage('done');
      expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next']);
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('still resumes when resolveResourceId fails for the clicker, without a resource ID', async () => {
    const t = await setup({ resolveResourceId: 'throws-for-bob', toolApprovers: 'anyone' });
    try {
      const first = await t.cardMessage('next');
      await t.click('next', first, bob);
      await t.cardMessage('done');
      expect(t.seen[1]).toEqual({ action: 'next', actor: 'U2', actorResourceId: undefined });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('finds a re-suspended call in history after a restart, and still checks who clicks', async () => {
    const t = await setup({ toolApprovers: 'requester' });
    try {
      const first = await t.cardMessage('next');
      await t.click('next', first);
      await t.cardMessage('done');
      await t.restart();
      await t.click('done', first, bob);
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);

      await t.click('done', first);
      await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'done']), {
        timeout: 5000,
      });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('ignores a click on a button the previous step also offered, once the next step shows', async () => {
    const t = await setup();
    try {
      const first = await t.cardMessage('next');
      const stepOneStop = t.buttonId('stop');
      await t.click('next', first);
      await t.cardMessage('done');
      // Both steps offer `stop`; this click was on step one's card.
      await t.click('stop', first, alice, stepOneStop);
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);

      await t.restart();
      await t.click('stop', first, alice, stepOneStop);
      await settle();
      expect(t.resumeStream).toHaveBeenCalledTimes(1);

      await t.click('stop', first);
      await vi.waitFor(() => expect(t.seen.map(entry => entry.action)).toEqual([undefined, 'next', 'stop']), {
        timeout: 5000,
      });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it("ignores a click resolveResourceId refuses, even when toolApprovers is 'anyone'", async () => {
    const t = await setup({ resolveResourceId: 'refuses-bob', toolApprovers: 'anyone' });
    try {
      const first = await t.cardMessage('next');
      await t.click('next', first, bob);
      await settle();
      expect(t.resumeStream).not.toHaveBeenCalled();

      await t.click('next', first);
      await t.cardMessage('done');
      expect(t.seen[1]).toMatchObject({ action: 'next', actor: 'U1' });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it("after a restart, doesn't take someone in the imported thread history for the requester", async () => {
    const earlier: Message = {
      id: 'earlier-1',
      threadId: 'C1:thread',
      text: 'which colour should we paint it?',
      formatted: { type: 'root', children: [] },
      raw: {},
      attachments: [],
      author: bob,
      metadata: { dateSent: new Date(Date.now() - 60_000), edited: false },
    };
    const t = await setup({ history: [earlier], toolApprovers: 'requester' });
    try {
      const first = await t.cardMessage('next');
      await t.restart();
      await t.click('next', first, bob);
      await settle();
      expect(t.resumeStream).not.toHaveBeenCalled();

      await t.click('next', first);
      expect(await t.cardMessage('done')).toBe(first);
      expect(t.seen[1]).toMatchObject({ action: 'next', actor: 'U1' });
    } finally {
      await t.cleanup();
    }
  }, 20_000);

  it('finds the paused call in history after a restart, and still checks who clicks', async () => {
    const t = await setup({ toolApprovers: 'requester' });
    try {
      const first = await t.cardMessage('next');
      await t.restart();
      await t.click('next', first, bob);
      await settle();
      expect(t.resumeStream).not.toHaveBeenCalled();

      await t.click('next', first);
      expect(await t.cardMessage('done')).toBe(first);
      expect(t.seen[1]).toEqual({ action: 'next', actor: 'U1', actorResourceId: 'slack:U1' });
    } finally {
      await t.cleanup();
    }
  }, 20_000);
});

describe('getChannelRun', () => {
  it('is undefined off channels', () => {
    expect(getChannelRun(undefined)).toBeUndefined();
    expect(getChannelRun(new RequestContext())).toBeUndefined();
  });
});

// One bot, two engines: the host pins each Mastra thread to the default
// durable agent or the evented one, and channel traffic must follow the pin.
describe('per-thread dispatchAgent', () => {
  const getLLM = useLoopScenarioAimock();

  async function setup(options: {
    decision?: 'approve' | 'deny';
    /** Pause on a `stepper` tool card whose `done` button finishes the call. */
    stepper?: boolean;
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
    } else if (options.stepper) {
      llm.on(
        { endpoint: 'chat', hasToolResult: false },
        { toolCalls: [{ id: 'step-1', name: 'stepper', arguments: {} }] },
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
        : options.stepper
          ? {
              stepper: createTool({
                id: 'stepper',
                description: 'Wait for the user to finish',
                inputSchema: z.object({}),
                resumeSchema: z.object({ action: z.string() }),
                execute: async (_input, context) => {
                  const action = (context.agent?.resumeData as { action?: string } | undefined)?.action;
                  if (action === 'done') return 'finished';
                  const toolCallId = context.agent!.toolCallId;
                  const doneCard: CardElement = {
                    type: 'card',
                    title: 'Finish',
                    children: [
                      { type: 'actions', children: [toolResumeButton({ toolCallId, action: 'done', label: 'Done' })] },
                    ],
                  };
                  await context.agent!.suspend({ channelCard: doneCard });
                },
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
    const resumeStream = {
      durable: vi.spyOn(durable, 'resumeStream'),
      evented: vi.spyOn(evented, 'resumeStream'),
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
      resumeStream,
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

  it('resumes a paused tool card on the agent pinned for its thread', async () => {
    const ctx = await setup({ stepper: true, dispatchAgent: 'evented-thread' });
    try {
      const chatThreadId = 'C2:thread';
      // Delivery holds until the run finishes, which takes the click.
      const delivery = ctx.sdk.processMessage(ctx.adapter, chatThreadId, ctx.messageOn(chatThreadId));
      const cards = () =>
        JSON.stringify([...ctx.adapter.postMessage.mock.calls, ...ctx.adapter.editMessage.mock.calls]);
      await vi.waitFor(() => expect(cards()).toMatch(/resume:step-1:done\./), { timeout: 10_000 });
      const actionId = cards().match(/resume:step-1:done\.[A-Za-z0-9_-]{4}/)![0];
      await ctx.sdk.processAction({
        actionId,
        adapter: ctx.adapter,
        messageId: 'reply',
        threadId: chatThreadId,
        thread: { id: chatThreadId, channelId: 'C2', isDM: false },
        user: { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false },
        raw: {},
      });
      await delivery;
      await vi.waitFor(() => expect(answers(ctx.adapter)).toBe(1), { timeout: 10_000 });
      expect(ctx.resumeStream.evented).toHaveBeenCalledTimes(1);
      expect(ctx.resumeStream.durable).not.toHaveBeenCalled();
    } finally {
      await ctx.close();
    }
  }, 30_000);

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
