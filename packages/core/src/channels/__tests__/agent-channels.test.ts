import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import { createOpenAI } from '@ai-sdk/openai-v5';
import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import { LLMock } from '@copilotkit/aimock';
import type { ChatMessage } from '@copilotkit/aimock';
import type { Author, FetchOptions, Message, Thread } from 'chat';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { Agent } from '../../agent';
import type { MastraDBMessage } from '../../agent/message-list';
import type { AgentSignalInput } from '../../agent/signals';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { ConsoleLogger, noopLogger } from '../../logger';
import type { IMastraLogger, LogFilter } from '../../logger';
import { REPROCESS_PART_KEY } from '../../processors/stream-reprocess';
import { RequestContext } from '../../request-context';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../storage/domains/memory/inmemory';
import { LocalFilesystem, Workspace, WORKSPACE_TOOLS } from '../../workspace';
import { AgentChannels } from '../agent-channels';
import { getChatModule } from '../chat-lazy';
import { ChannelSessionRejectedError } from '../errors';
import { formatToolApproval } from '../formatting';
import { matchesDomain, extractUrls } from '../inline-media';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '../output-processor';
import type { PendingApprovalRecord } from '../stream-helpers';
import { NEW_CHANNEL_THREAD_KEY } from '../thread-link-processor';
import type { ChannelAdapterBaseConfig, ChannelContext, ChannelHandler, ResolveResourceId } from '../types';

// Minimal mock adapter that satisfies the Chat SDK's Adapter interface
function createMockAdapter(name: string) {
  return {
    name,
    postMessage: vi.fn().mockResolvedValue({ id: 'sent-1', text: 'ok' }),
    editMessage: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    addReaction: vi.fn().mockResolvedValue(undefined),
    removeReaction: vi.fn().mockResolvedValue(undefined),
    handleWebhook: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })),
    initialize: vi.fn().mockResolvedValue(undefined),
    fetchMessages: vi.fn().mockResolvedValue([]),
    encodeThreadId: vi.fn((...parts: string[]) => parts.join(':')),
    decodeThreadId: vi.fn((id: string) => id.split(':')),
    channelIdFromThreadId: vi.fn((id: string) => id.split(':').slice(0, 2).join(':')),
    renderFormatted: vi.fn((text: string) => text),
    fetchThread: vi.fn().mockResolvedValue(null),
    startTyping: vi.fn().mockResolvedValue(undefined),
    parseMessage: vi.fn((raw: unknown) => raw),
    userName: 'TestBot',
  } as any;
}

// A live render context: real ones always carry `wrapStream` (issue #31310 guards on it).
const liveRender = {
  platform: 'slack',
  chatThread: { post: vi.fn() },
  wrapStream: (stream: unknown) => stream,
} as never;
// The method-less object a JSON snapshot round-trip leaves on a replica's request context.
const huskRender = { platform: 'slack', chatThread: {}, streaming: { enabled: false } } as never;

function createMockAgent(name = 'test-agent') {
  return {
    id: name,
    name,
    stream: vi.fn().mockResolvedValue({
      textStream: new ReadableStream({
        start(controller) {
          controller.enqueue('Hello!');
          controller.close();
        },
      }),
    }),
    sendMessage: vi.fn().mockReturnValue({
      accepted: Promise.resolve({ action: 'deliver', runId: 'run-1' }),
    }),
    subscribeToThread: vi.fn().mockResolvedValue({
      stream: (async function* () {})(),
      activeRunId: () => null,
      abort: () => false,
      unsubscribe: vi.fn(),
    }),
    getMemory: vi.fn().mockResolvedValue(null),
    listSuspendedRuns: vi.fn().mockResolvedValue({ runs: [], total: 0 }),
    logger: { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() },
  } as any;
}

describe('AgentChannels', () => {
  let agentChannels: AgentChannels;
  let mockAgent: ReturnType<typeof createMockAgent>;

  beforeEach(() => {
    mockAgent = createMockAgent();
    agentChannels = new AgentChannels({
      adapters: {
        discord: createMockAdapter('discord'),
        slack: createMockAdapter('slack'),
      },
    });
    agentChannels.__setAgent(mockAgent);
  });

  describe('adapters', () => {
    it('returns all adapters', () => {
      expect(Object.keys(agentChannels.adapters)).toEqual(['discord', 'slack']);
    });

    it('returns a specific adapter by key', () => {
      const adapter = agentChannels.adapters['discord'];
      expect(adapter).toBeDefined();
      expect(adapter!.name).toBe('discord');
    });

    it('returns undefined for unknown adapter key', () => {
      expect(agentChannels.adapters['teams']).toBeUndefined();
    });
  });

  describe('getTools', () => {
    it('generates reaction tools', () => {
      const tools = agentChannels.getTools();
      const toolNames = Object.keys(tools);

      expect(toolNames).toContain('add_reaction');
      expect(toolNames).toContain('remove_reaction');
      expect(toolNames).toHaveLength(2);
    });

    it('returns no tools when tools: false', () => {
      const disabled = new AgentChannels({
        adapters: { test: createMockAdapter('test') },
        tools: false,
      });
      expect(Object.keys(disabled.getTools())).toHaveLength(0);
    });
  });

  describe('channel tools are not auto-injected into an agent toolset', () => {
    it('resolves a channel-bearing agent toolset without the channel tools', async () => {
      // getTools() still returns the channel tools (the explicit opt-in)...
      const channels = new AgentChannels({ adapters: { discord: createMockAdapter('discord') } });
      expect(Object.keys(channels.getTools())).toContain('add_reaction');

      // ...but attaching channels to an agent does not inject them into the
      // agent's resolved toolset.
      const agent = new Agent({
        id: 'no-auto-tools',
        name: 'no-auto-tools',
        instructions: 'test',
        model: 'openai/gpt-4o',
      });
      agent.setChannels(channels);

      const resolved = await agent.getToolsForExecution({});
      const toolNames = Object.keys(resolved);
      expect(toolNames).not.toContain('add_reaction');
      expect(toolNames).not.toContain('remove_reaction');
    });

    it('resolves the channel tools when passed explicitly via tools: { ...channels.getTools() }', async () => {
      const channels = new AgentChannels({ adapters: { discord: createMockAdapter('discord') } });
      const agent = new Agent({
        id: 'explicit-tools',
        name: 'explicit-tools',
        instructions: 'test',
        model: 'openai/gpt-4o',
        tools: { ...(channels.getTools() as Record<string, any>) },
      });
      agent.setChannels(channels);

      const resolved = await agent.getToolsForExecution({});
      const toolNames = Object.keys(resolved);
      expect(toolNames).toContain('add_reaction');
      expect(toolNames).toContain('remove_reaction');
    });
  });

  describe('getInputProcessors', () => {
    it('adds ChatChannelProcessor by default', () => {
      const processors = agentChannels.getInputProcessors();
      expect(processors).toHaveLength(1);
      expect(processors[0]!.id).toBe('chat-channel-context');
    });

    it('skips ChatChannelProcessor entirely when threadContext.addSystemMessage is false', () => {
      const disabled = new AgentChannels({
        adapters: { test: createMockAdapter('test') },
        threadContext: { addSystemMessage: false },
      });
      expect(disabled.getInputProcessors()).toEqual([]);
    });

    it('skips when the user already provided a ChatChannelProcessor', () => {
      const userProcessor = { id: 'chat-channel-context', processInputStep: () => undefined } as any;
      expect(agentChannels.getInputProcessors([userProcessor])).toEqual([]);
    });

    it('adds the generative UI processor when an adapter opts in, independent of the system message', () => {
      const channels = new AgentChannels({
        adapters: { slack: { adapter: createMockAdapter('slack'), generativeUI: true } },
        threadContext: { addSystemMessage: false },
      });
      expect(channels.getInputProcessors().map(p => p.id)).toEqual(['chat-channel-generative-ui']);
    });

    it('ignores generativeUI on adapters other than Slack', () => {
      const channels = new AgentChannels({
        adapters: { discord: { adapter: createMockAdapter('discord'), generativeUI: true } },
      });
      expect(channels.getInputProcessors().map(p => p.id)).not.toContain('chat-channel-generative-ui');
    });

    it('leaves out the generative UI processor by default', () => {
      expect(agentChannels.getInputProcessors().map(p => p.id)).not.toContain('chat-channel-generative-ui');
    });
  });

  describe('resolveRunRender (reply stream)', () => {
    function channelsForReplyMode() {
      return new AgentChannels({
        adapters: { slack: { adapter: createMockAdapter('slack'), replyMode: 'tool' } },
        threadContext: { addSystemMessage: false },
      });
    }

    it('uses the live render context a message stashed, without a thread read', async () => {
      const channels = channelsForReplyMode();
      const buildRenderContextForThread = vi.spyOn(channels as any, 'buildRenderContextForThread');
      const requestContext = new RequestContext();
      requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, liveRender);

      expect(await (channels as any).resolveRunRender(requestContext)).toBe(liveRender);
      expect(buildRenderContextForThread).not.toHaveBeenCalled();
    });

    it('rebuilds from the thread when a replica left a method-less husk (#31310)', async () => {
      const channels = channelsForReplyMode();
      const buildRenderContextForThread = vi
        .spyOn(channels as any, 'buildRenderContextForThread')
        .mockResolvedValue(liveRender);
      const requestContext = new RequestContext();
      requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, huskRender);
      requestContext.set('MastraMemory', { thread: { id: 'thread-1' }, resourceId: 'resource-1' });

      expect(await (channels as any).resolveRunRender(requestContext)).toBe(liveRender);
      expect(buildRenderContextForThread).toHaveBeenCalledWith('thread-1');
    });

    it('caches the rebuilt render for later chunks instead of rebuilding per chunk (#31310)', async () => {
      const channels = channelsForReplyMode();
      const buildRenderContextForThread = vi
        .spyOn(channels as any, 'buildRenderContextForThread')
        .mockResolvedValue(liveRender);
      const requestContext = new RequestContext();
      requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, huskRender);
      requestContext.set('MastraMemory', { thread: { id: 'thread-1' }, resourceId: 'resource-1' });
      const state: Record<string, unknown> = {};

      await (channels as any).resolveRunRender(requestContext, state);
      await (channels as any).resolveRunRender(requestContext, state);

      expect(state.render).toBe(liveRender);
      expect(buildRenderContextForThread).toHaveBeenCalledTimes(1);
    });
  });

  describe('replyMode and threadLink', () => {
    it('installs reply mode, its stream and the thread link, and hides reply text and tool calls', () => {
      const channels = new AgentChannels({
        adapters: {
          slack: {
            adapter: createMockAdapter('slack'),
            replyMode: 'tool',
            threadLink: ({ threadId }) => `https://app.test/threads/${threadId}`,
          },
        },
        threadContext: { addSystemMessage: false },
      });
      expect(channels.getInputProcessors().map(p => p.id)).toEqual(['channel-reply-mode']);
      expect(channels.getOutputProcessors().map(p => p.id)).toEqual([
        'channel-thread-link',
        'chat-channel-render',
        'channel-reply-stream',
      ]);
      expect((channels as any).adapterConfigs.slack).toMatchObject({ textDisplay: 'hidden', toolDisplay: 'hidden' });
    });

    it('treats display settings passed as undefined as unset', () => {
      const channels = new AgentChannels({
        adapters: {
          slack: {
            adapter: createMockAdapter('slack'),
            replyMode: 'tool',
            toolDisplay: undefined,
            typingStatus: undefined,
          },
        },
        threadContext: { addSystemMessage: false },
      });
      const cfg = (channels as any).adapterConfigs.slack;
      expect(cfg).toMatchObject({ textDisplay: 'hidden', toolDisplay: 'hidden' });
      expect(cfg.typingStatus).toBeTypeOf('function');
    });

    it('keeps display settings the adapter sets itself', () => {
      const channels = new AgentChannels({
        adapters: { slack: { adapter: createMockAdapter('slack'), replyMode: 'tool', toolDisplay: 'compact' } as any },
      });
      expect((channels as any).adapterConfigs.slack).toMatchObject({ textDisplay: 'hidden', toolDisplay: 'compact' });
    });

    it('adds nothing when no adapter asks for it', () => {
      expect(agentChannels.getInputProcessors().map(p => p.id)).not.toContain('channel-reply-mode');
      expect(agentChannels.getOutputProcessors().map(p => p.id)).toEqual(['chat-channel-render']);
    });

    // A restored run (another process, or a restart) has `channel`, which is plain data and survives the
    // request-context snapshot, but not the render context, which holds live chat drivers.
    async function linkRestoredRun(adapterConfig: { textDisplay?: 'show' | 'hidden' }) {
      const channels = new AgentChannels({
        adapters: {
          slack: {
            adapter: createMockAdapter('slack'),
            replyMode: 'tool',
            threadLink: ({ threadId }) => `https://app.test/threads/${threadId}`,
            ...adapterConfig,
          },
        },
        threadContext: { addSystemMessage: false },
      });
      const requestContext = new RequestContext();
      requestContext.set('channel', { platform: 'slack', isDM: false } as ChannelContext);
      requestContext.set('MastraMemory', { thread: { id: 't1' }, resourceId: 'slack:U1' });
      requestContext.set(NEW_CHANNEL_THREAD_KEY, true);
      const state: Record<string, unknown> = {};
      const part = (type: string, payload: Record<string, unknown> = {}) => ({
        type,
        runId: 'r',
        from: 'AGENT',
        payload,
      });
      const link = channels.getOutputProcessors().find(p => p.id === 'channel-thread-link')!;

      await link.processOutputStream({
        part: part('text-delta', { id: 'b1', text: 'Hi' }),
        state,
        requestContext,
      } as any);
      const toolCall = part('tool-call', { toolCallId: 'c1', toolName: 'lookup', args: { q: 'x' } });
      const afterText = await link.processOutputStream({ part: toolCall, state, requestContext } as any);
      return { toolCall, afterText, setAside: state[REPROCESS_PART_KEY] };
    }

    it('links a restored run whose render context did not survive the request-context snapshot (#31310)', async () => {
      const { toolCall, afterText, setAside } = await linkRestoredRun({ textDisplay: 'show' });

      expect(afterText).toMatchObject({
        type: 'text-delta',
        payload: { text: '\n\n[Open thread ↗](https://app.test/threads/t1)' },
      });
      expect(setAside).toBe(toolCall);
    });

    // Reply mode hides reply text by default, so a link in it never reaches the thread, and setting the
    // tool call aside for it only risks losing the call.
    it('adds no link to a restored run whose reply text is hidden', async () => {
      const { toolCall, afterText, setAside } = await linkRestoredRun({});

      expect(afterText).toBe(toolCall);
      expect(setAside).toBeUndefined();
    });
  });

  describe('channelConfig', () => {
    it('exposes the original ChannelConfig (round-trippable)', () => {
      const discord = createMockAdapter('discord');
      const slack = createMockAdapter('slack');
      const handlers = { onDirectMessage: false } as const;
      const originalConfig = {
        adapters: { discord, slack: { adapter: slack, gateway: true } },
        handlers,
        inlineMedia: ['image/png', 'image/jpeg'],
        inlineLinks: ['imgur.com'],
        userName: 'TestBot',
        threadContext: { maxMessages: 5 },
        tools: false,
        chatOptions: { dedupeTtlMs: 1000 },
      };
      const channels = new AgentChannels(originalConfig as any);

      expect(channels.channelConfig).toBe(originalConfig);
    });

    it('preserves the per-adapter streaming option', () => {
      const adapter = createMockAdapter('test');
      const streaming = new AgentChannels({
        adapters: { test: { adapter, streaming: { updateIntervalMs: 250 } } },
      });
      expect(streaming.channelConfig.adapters.test).toMatchObject({
        streaming: { updateIntervalMs: 250 },
      });

      const buffered = new AgentChannels({ adapters: { test: createMockAdapter('test') } });
      // No adapter config wrapping means no streaming opt-in.
      expect((buffered.channelConfig.adapters.test as any).streaming).toBeUndefined();
    });

    it('lets a provider rebuild AgentChannels while preserving existing adapters', () => {
      // Simulate the SlackProvider merge pattern: agent author configured Discord,
      // then a provider needs to inject Slack without losing Discord.
      const discord = createMockAdapter('discord');
      const original = new AgentChannels({
        adapters: { discord },
        userName: 'OriginalBot',
      });

      const slack = createMockAdapter('slack');
      const merged = new AgentChannels({
        ...original.channelConfig,
        adapters: { ...original.channelConfig.adapters, slack },
        userName: 'ProviderBot',
      });

      expect(Object.keys(merged.adapters).sort()).toEqual(['discord', 'slack']);
      expect(merged.adapters.discord).toBe(discord);
      expect(merged.adapters.slack).toBe(slack);
    });
  });

  describe('getWebhookRoutes', () => {
    it('generates one route per adapter', () => {
      const routes = agentChannels.getWebhookRoutes();
      expect(routes).toHaveLength(2);
    });

    it('generates routes with correct paths', () => {
      const routes = agentChannels.getWebhookRoutes();
      const paths = routes.map(r => r.path);

      expect(paths).toContain('/api/agents/test-agent/channels/discord/webhook');
      expect(paths).toContain('/api/agents/test-agent/channels/slack/webhook');
    });

    it('generates POST routes without auth', () => {
      const routes = agentChannels.getWebhookRoutes();

      for (const route of routes) {
        expect(route.method).toBe('POST');
        expect(route.requiresAuth).toBe(false);
      }
    });

    it('adds adapter CORS config to generated webhook routes', () => {
      const channels = new AgentChannels({
        adapters: {
          web: {
            adapter: createMockAdapter('web'),
            cors: {
              origin: ['https://customer-saas.example'],
              credentials: true,
            },
          },
        },
      });
      channels.__setAgent(mockAgent);

      const route = channels.getWebhookRoutes()[0];

      expect(route?.cors).toEqual({
        origin: ['https://customer-saas.example'],
        credentials: true,
      });
    });

    it('handles Hono contexts without ExecutionContext without throwing', async () => {
      const webhookFn = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      (agentChannels as any).initPromise = Promise.resolve();
      (agentChannels as any).chat = { webhooks: { slack: webhookFn } };

      const slackRoute = agentChannels.getWebhookRoutes().find(route => route.path.endsWith('/slack/webhook')) as any;
      expect(slackRoute).toBeDefined();

      const handler = await slackRoute.createHandler({} as any);
      const request = new Request('http://localhost/api/agents/test-agent/channels/slack/webhook', {
        method: 'POST',
        body: JSON.stringify({ type: 'url_verification', challenge: 'abc' }),
        headers: { 'content-type': 'application/json' },
      });

      const ctx = {
        req: { raw: request },
        json: (body: unknown, status?: number) => new Response(JSON.stringify(body), { status: status ?? 200 }),
        get executionCtx() {
          throw new Error('This context has no ExecutionContext');
        },
      } as any;

      await expect(handler(ctx)).resolves.toBeInstanceOf(Response);
      expect(webhookFn).toHaveBeenCalledTimes(1);
      expect(webhookFn).toHaveBeenCalledWith(request, undefined);
    });
  });

  describe('sdk getter', () => {
    it('returns null before initialization', () => {
      expect(agentChannels.sdk).toBeNull();
    });

    it('returns Chat instance after initialization', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      expect(agentChannels.sdk).not.toBeNull();
      expect(agentChannels.sdk).toHaveProperty('onDirectMessage');
      expect(agentChannels.sdk).toHaveProperty('onNewMention');
      expect(agentChannels.sdk).toHaveProperty('onReaction');
    });

    it('allows registering additional event handlers', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      const handler = vi.fn();
      // Should not throw - handler is added alongside our internal handlers
      agentChannels.sdk!.onReaction(handler);

      // Verify handler was registered (Chat SDK uses array, so multiple handlers work)
      expect(agentChannels.sdk).not.toBeNull();
    });

    it('exposes Chat SDK methods for custom event handling', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      // Verify common Chat SDK methods are available
      expect(typeof agentChannels.sdk!.onDirectMessage).toBe('function');
      expect(typeof agentChannels.sdk!.onNewMention).toBe('function');
      expect(typeof agentChannels.sdk!.onReaction).toBe('function');
      expect(typeof agentChannels.sdk!.onNewMessage).toBe('function');
    });
  });

  describe('subscribeThread', () => {
    const externalThreadId = 'slack:C1:1700000000.000100';
    let memoryStore: InMemoryMemory;

    beforeEach(() => {
      memoryStore = new InMemoryMemory({ db: new InMemoryDB() });
      mockAgent.getMastraInstance = () => ({
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      });
    });

    function botThread() {
      return {
        id: externalThreadId,
        channelId: 'slack:C1',
        adapter: agentChannels.adapters.slack,
      } as unknown as Thread;
    }

    it('maps and subscribes a thread the bot started itself', async () => {
      const mastraThread = await agentChannels.subscribeThread({ thread: botThread(), resourceId: 'digest-bot' });

      expect(mastraThread.resourceId).toBe('digest-bot');
      const stored = await memoryStore.getThreadById({ threadId: mastraThread.id });
      expect(stored?.metadata).toMatchObject({
        channel_platform: 'slack',
        channel_externalThreadId: externalThreadId,
        channel_subscribed: 'true',
      });
      expect(await agentChannels.sdk!.getState().isSubscribed(externalThreadId)).toBe(true);
    });

    it('reuses an existing mapping and keeps its owner', async () => {
      const first = await agentChannels.subscribeThread({ thread: botThread(), resourceId: 'original-owner' });
      const second = await agentChannels.subscribeThread({ thread: botThread(), resourceId: 'someone-else' });

      expect(second.id).toBe(first.id);
      expect(second.resourceId).toBe('original-owner');
      const { threads } = await memoryStore.listThreads({
        filter: { metadata: { channel_externalThreadId: externalThreadId } },
      });
      expect(threads).toHaveLength(1);
    });

    it('uses the provided threadId for a new mapping', async () => {
      const mastraThread = await agentChannels.subscribeThread({
        thread: botThread(),
        resourceId: 'digest-bot',
        threadId: 'digest-thread-1',
      });
      expect(mastraThread.id).toBe('digest-thread-1');
    });

    it('throws when the agent is not registered with Mastra', async () => {
      mockAgent.getMastraInstance = () => undefined;
      await expect(agentChannels.subscribeThread({ thread: botThread(), resourceId: 'x' })).rejects.toThrow(
        /registered with a Mastra instance/,
      );
    });
  });

  describe('render context for a run started off the platform', () => {
    it('waits for initialization still in flight instead of resolving nothing', async () => {
      const memoryStore = new InMemoryMemory({ db: new InMemoryDB() });
      await memoryStore.saveThread({
        thread: {
          id: 'woken-thread',
          resourceId: 'r',
          title: '',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { channel_platform: 'slack', channel_externalThreadId: 'slack:C1:1700000000.000100' },
        },
      });
      let releaseInit!: () => void;
      const initGate = new Promise<void>(resolve => (releaseInit = resolve));
      let storeCalls = 0;
      const mastra = {
        // Hold the first lookup (initialization's) so the thread rebuild runs while init is in flight.
        getStorage: () => ({
          getStore: async () => (storeCalls++ === 0 ? initGate.then(() => memoryStore) : memoryStore),
        }),
        getServer: () => null,
        getLogger: () => noopLogger,
      };
      mockAgent.getMastraInstance = () => mastra;
      void agentChannels.initialize(mastra as any);

      const render = agentChannels.buildRenderContextForThread('woken-thread');
      setTimeout(releaseInit, 10);

      expect(await render).toMatchObject({ platform: 'slack' });
    });

    /**
     * An agent whose platform starts with `connect`, and a way to time a run on a thread linked to it.
     * `threadRead` settles once the run has read that thread, which it does right before it waits for the start.
     */
    async function agentStartingWith(connect: (threadRead: Promise<void>) => Promise<void>) {
      const { MockLanguageModelV2, convertArrayToReadableStream } = await import('@internal/ai-sdk-v5/test');
      const { Mastra } = await import('../../mastra');
      const { InMemoryStore } = await import('../../storage/mock');
      const { MockMemory } = await import('../../memory/mock');
      const storage = new InMemoryStore();
      const threads = (await storage.getStore('memory'))!;
      await threads.saveThread({
        thread: {
          id: 'woken-thread',
          resourceId: 'r',
          title: '',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { channel_platform: 'slack', channel_externalThreadId: 'slack:C1:1700000000.000100' },
        },
      });
      const threadRead = Promise.withResolvers<void>();
      const readThread = threads.getThreadById.bind(threads);
      vi.spyOn(threads, 'getThreadById').mockImplementation(async args => {
        const thread = await readThread(args);
        threadRead.resolve();
        return thread;
      });
      const adapter = createMockAdapter('slack');
      adapter.initialize = () => connect(threadRead.promise);
      const agent = new Agent({
        id: 'bot',
        name: 'bot',
        instructions: 'Answer briefly.',
        // Its own store, so that only the channel lookup reads the thread above.
        memory: new MockMemory({ storage: new InMemoryStore() }),
        model: new MockLanguageModelV2({
          doStream: async () => ({
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Done' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          }),
        }),
        channels: { adapters: { slack: adapter } },
      });
      const mastra = new Mastra({ agents: { agent }, storage, logger: false });
      const run = async () => {
        const startedAt = Date.now();
        const output = await agent.stream('Hello', { memory: { thread: 'woken-thread', resource: 'r' } });
        expect(await output.text).toBe('Done');
        return Date.now() - startedAt;
      };
      return { adapter, mastra, run };
    }

    it('delays runs by at most 10 seconds in total when a platform never finishes starting', async () => {
      const { mastra, run } = await agentStartingWith(() => new Promise(() => {}));
      try {
        expect(await run()).toBeLessThan(15_000);
        expect(await run()).toBeLessThan(5_000);
      } finally {
        await mastra.shutdown({ drainTimeout: 0 });
      }
    }, 60_000);

    it('goes on without the channel as soon as a platform fails to start', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      const { adapter, mastra, run } = await agentStartingWith(async threadRead => {
        await threadRead;
        // Lets the run get from the read to the wait.
        await new Promise(resolve => setImmediate(resolve));
        throw new Error('invalid token');
      });
      try {
        expect(await run()).toBeLessThan(5_000);
        expect(adapter.postMessage).not.toHaveBeenCalled();
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
        await mastra.shutdown({ drainTimeout: 0 });
      }
    }, 30_000);
  });

  describe('repeated initialization', () => {
    it('does not accumulate duplicate handler registrations when initialize is called again', async () => {
      const chatMod = await getChatModule();
      const registrationMethods = [
        'onDirectMessage',
        'onNewMention',
        'onSubscribedMessage',
        'onSlashCommand',
        'onAction',
      ] as const;
      let slashHandlers: ((event: any) => Promise<void>)[] = [];
      const spies = registrationMethods.map(method => {
        const spy = vi.spyOn(chatMod.Chat.prototype as any, method);
        if (method === 'onSlashCommand') {
          spy.mockImplementation((handler: any) => {
            slashHandlers.push(handler);
          });
        }
        return spy;
      });
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      try {
        await agentChannels.initialize(mockMastra);
        const firstSdk = agentChannels.sdk;
        expect(firstSdk).not.toBeNull();

        // Second, sequential initialization after the first has fully resolved
        await agentChannels.initialize(mockMastra);

        // Same Chat SDK instance — a second instance would carry its own handlers
        expect(agentChannels.sdk).toBe(firstSdk);

        // Each inbound handler is registered exactly once
        for (const spy of spies) {
          expect(spy).toHaveBeenCalledTimes(1);
        }

        // One emitted event reaches exactly one callback and produces one agent send
        expect(slashHandlers).toHaveLength(1);
        await slashHandlers[0]!({
          adapter: agentChannels.adapters.discord,
          channel: { id: 'channel-1', isDM: false, channelVisibility: 'public' },
          command: '/weather',
          text: 'London',
          triggerId: 'interaction-1',
          user: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes', isBot: false, isMe: false },
          raw: { id: 'interaction-1' },
          openModal: vi.fn(),
        });
        expect(mockAgent.sendMessage).toHaveBeenCalledTimes(1);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });
  });

  describe('slash command handling', () => {
    it('registers a catch-all slash command handler and routes commands to the agent', async () => {
      const chatMod = await getChatModule();
      let registeredHandler: ((event: any) => Promise<void>) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onSlashCommand').mockImplementation((handler: any) => {
        registeredHandler = handler;
      });
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      try {
        await agentChannels.initialize(mockMastra);
        expect(registeredHandler).toBeDefined();

        await registeredHandler!({
          adapter: agentChannels.adapters.discord,
          channel: { id: 'channel-1', isDM: false, channelVisibility: 'public' },
          command: '/weather',
          text: 'London',
          triggerId: 'interaction-1',
          user: {
            userId: 'user-1',
            userName: 'tyler',
            fullName: 'Tyler Barnes',
            isBot: false,
            isMe: false,
          },
          raw: { id: 'interaction-1' },
          openModal: vi.fn(),
        });

        expect(mockAgent.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ contents: '/weather London' }),
          expect.objectContaining({ resourceId: 'discord:user-1' }),
        );
      } finally {
        spy.mockRestore();
      }
    });

    it('supports custom slash command handlers', async () => {
      const chatMod = await getChatModule();
      let registeredHandler: ((event: any) => Promise<void>) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onSlashCommand').mockImplementation((handler: any) => {
        registeredHandler = handler;
      });
      const customHandler = vi.fn().mockResolvedValue(undefined);
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onSlashCommand: customHandler },
      });
      channels.__setAgent(mockAgent);
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;
      const event = { command: '/help' } as any;

      try {
        await channels.initialize(mockMastra);
        await registeredHandler!(event);
        expect(customHandler).toHaveBeenCalledWith(
          event,
          expect.any(Function),
          expect.objectContaining({ mastra: mockMastra }),
        );
        expect(mockAgent.sendMessage).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('does not register slash command handling when disabled', async () => {
      const chatMod = await getChatModule();
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onSlashCommand');
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onSlashCommand: false },
      });
      channels.__setAgent(mockAgent);
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      try {
        await channels.initialize(mockMastra);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('action handling', () => {
    function makeMastra() {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      return {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
        pubsub: new EventEmitterPubSub(),
      } as any;
    }

    function makeActionEvent(adapter: any, actionId: string) {
      return {
        actionId,
        adapter,
        messageId: 'card-1',
        threadId: 'channel-1:thread-1',
        user: { userId: 'clicker-1', userName: 'clicker', fullName: 'Clicker' },
        raw: {},
      };
    }

    it('ignores non-approval action ids by default', async () => {
      const adapter = createMockAdapter('discord');
      const channels = new AgentChannels({ adapters: { discord: adapter } });
      channels.__setAgent(mockAgent);
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      channels.__setLogger(logger as any);
      await channels.initialize(makeMastra());

      await expect((channels.sdk as any).processAction(makeActionEvent(adapter, 'retry'))).resolves.not.toThrow();

      expect(mockAgent.sendMessage).not.toHaveBeenCalled();
      expect(adapter.editMessage).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    async function continueChannels(adapter: any, handlers: Record<string, unknown>) {
      const channels = new AgentChannels({ adapters: { [adapter.name]: adapter }, handlers });
      channels.__setAgent(mockAgent);
      channels.__setLogger({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any);
      await channels.initialize(makeMastra());
      return channels;
    }

    it('sends Continue. from the clicker through onSubscribedMessage on a run_continue click', async () => {
      const adapter = createMockAdapter('discord');
      const onSubscribedMessage = vi.fn().mockResolvedValue(undefined);
      const channels = await continueChannels(adapter, { onSubscribedMessage });

      await (channels.sdk as any).processAction(makeActionEvent(adapter, 'run_continue'));

      expect(onSubscribedMessage).toHaveBeenCalledTimes(1);
      const [thread, message, defaultHandler, ctx] = onSubscribedMessage.mock.calls[0]!;
      expect(thread.id).toBe('channel-1:thread-1');
      expect(message.text).toBe('Continue.');
      expect(message.isMention).toBe(true);
      expect(message.author.userId).toBe('clicker-1');
      expect(message.threadId).toBe('channel-1:thread-1');
      expect(defaultHandler).toEqual(expect.any(Function));
      expect(ctx.requestContext).toBeInstanceOf(RequestContext);
    });

    it('continues the top-level conversation when the clicked card was posted outside a thread', async () => {
      const adapter = createMockAdapter('slack');
      adapter.decodeThreadId = vi.fn((id: string) => {
        const [, channel, threadTs] = id.split(':');
        return { channel, threadTs };
      });
      adapter.encodeThreadId = vi.fn(({ channel, threadTs }: any) => `slack:${channel}:${threadTs}`);
      adapter.isDM = vi.fn(() => true);
      const onSubscribedMessage = vi.fn().mockResolvedValue(undefined);
      const channels = await continueChannels(adapter, { onSubscribedMessage });

      // Slack reports a top-level card's own ts as its thread.
      await (channels.sdk as any).processAction({
        ...makeActionEvent(adapter, 'run_continue'),
        messageId: '1700.1',
        threadId: 'slack:D1:1700.1',
      });

      const [thread, message] = onSubscribedMessage.mock.calls[0]!;
      expect(thread.id).toBe('slack:D1:');
      expect(thread.isDM).toBe(true);
      expect(message.threadId).toBe('slack:D1:');
    });

    it('keeps the context a custom onAction set before continuing', async () => {
      const adapter = createMockAdapter('discord');
      const onSubscribedMessage = vi.fn().mockResolvedValue(undefined);
      const onAction = vi.fn(async (_event: any, defaultHandler: () => Promise<void>, ctx: any) => {
        ctx.requestContext.set('tenantId', 'tenant-42');
        ctx.signalMetadata.source = 'button';
        await defaultHandler();
      });
      const channels = await continueChannels(adapter, { onAction, onSubscribedMessage });

      await (channels.sdk as any).processAction(makeActionEvent(adapter, 'run_continue'));

      const ctx = onSubscribedMessage.mock.calls[0]![3];
      expect(ctx.requestContext.get('tenantId')).toBe('tenant-42');
      expect(ctx.signalMetadata.source).toBe('button');
    });

    it('ignores a run_continue click outside a thread', async () => {
      const adapter = createMockAdapter('discord');
      const onSubscribedMessage = vi.fn().mockResolvedValue(undefined);
      const channels = await continueChannels(adapter, { onSubscribedMessage });

      await (channels.sdk as any).processAction({ ...makeActionEvent(adapter, 'run_continue'), threadId: '' });

      expect(onSubscribedMessage).not.toHaveBeenCalled();
    });

    it('passes action events to a custom handler with defaultHandler and context', async () => {
      const chatMod = await getChatModule();
      let registeredHandler: ((event: any) => Promise<void>) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onAction').mockImplementation((handler: any) => {
        registeredHandler = handler;
      });
      const customHandler = vi.fn().mockResolvedValue(undefined);
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onAction: customHandler },
      });
      channels.__setAgent(mockAgent);
      const mockMastra = makeMastra();
      const event = { actionId: 'retry' } as any;

      try {
        await channels.initialize(mockMastra);
        expect(registeredHandler).toBeDefined();
        await registeredHandler!(event);
        expect(customHandler).toHaveBeenCalledWith(
          event,
          expect.any(Function),
          expect.objectContaining({ mastra: mockMastra, requestContext: expect.any(RequestContext) }),
        );
        expect(mockAgent.sendMessage).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('runs the built-in approval handling when a custom handler delegates to defaultHandler', async () => {
      const adapter = createMockAdapter('discord');
      adapter.channelIdFromThreadId.mockImplementation((id: string) => id.split(':')[0]);
      const onAction = vi.fn(async (_event: any, defaultHandler: () => Promise<void>) => {
        await defaultHandler();
      });
      const channels = new AgentChannels({ adapters: { discord: adapter }, handlers: { onAction } });
      channels.__setAgent(mockAgent);
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      channels.__setLogger(logger as any);
      await channels.initialize(makeMastra());

      await (channels.sdk as any).processAction(makeActionEvent(adapter, 'tool_approve:tool-call-1'));

      expect(onAction).toHaveBeenCalledTimes(1);
      // The approval body ran: it reached the thread-mapping lookup and warned about the missing mapping.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('No mapped channel thread found for tool approval action'),
        expect.anything(),
      );
    });

    it('passes values a custom handler stamps on ctx.requestContext through to dispatchApproval', async () => {
      const adapter = createMockAdapter('discord');
      const onAction = vi.fn(async (_event: any, defaultHandler: () => Promise<void>, ctx: any) => {
        ctx.requestContext.set('tenantId', 'tenant-42');
        await defaultHandler();
      });
      const channels = new AgentChannels({ adapters: { discord: adapter }, handlers: { onAction } });
      channels.__setAgent(mockAgent);
      channels.__setLogger({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any);
      await channels.initialize(makeMastra());

      (channels as any).findThreadMapping = vi
        .fn()
        .mockResolvedValue({ thread: { id: 'mastra-thread-1', resourceId: 'resource-1' } });
      (channels as any).pendingApprovalCards.set('tool-call-1', {
        runId: 'run-1',
        toolName: 'lookup',
        args: {},
      });
      const dispatchApproval = vi.fn().mockResolvedValue(undefined);
      (channels as any).dispatchApproval = dispatchApproval;

      await (channels.sdk as any).processAction({
        ...makeActionEvent(adapter, 'tool_approve:tool-call-1'),
        thread: { id: 'channel-1:thread-1', channelId: 'channel-1', isDM: false },
      });

      expect(dispatchApproval).toHaveBeenCalledTimes(1);
      const { requestContext } = dispatchApproval.mock.calls[0]![0];
      expect(requestContext.get('tenantId')).toBe('tenant-42');
      expect(requestContext.get('channel')).toBeDefined();
    });

    describe('function-form toolDisplay owns the resolved approval card (#23512)', () => {
      async function setup(toolDisplay: (event: any) => any, isDM = false) {
        const adapter = createMockAdapter('slack');
        (adapter as any).isDM = vi.fn(() => isDM);
        const channels = new AgentChannels({ adapters: { slack: { adapter, toolDisplay } } });
        channels.__setAgent(mockAgent);
        channels.__setLogger({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any);
        await channels.initialize(makeMastra());
        (channels as any).findThreadMapping = vi
          .fn()
          .mockResolvedValue({ thread: { id: 'mastra-thread-1', resourceId: 'resource-1' } });
        (channels as any).pendingApprovalCards.set('tool-call-1', {
          runId: 'run-1',
          toolName: 'deleteCustomerTool',
          args: { id: 'c-1' },
        });
        const dispatchApproval = vi.fn().mockResolvedValue(undefined);
        const dispatchDecline = vi.fn().mockResolvedValue(undefined);
        (channels as any).dispatchApproval = dispatchApproval;
        (channels as any).dispatchDecline = dispatchDecline;
        const postEphemeral = vi.fn().mockResolvedValue({ id: 'e1', threadId: 'channel-1:thread-1', raw: {} });
        (adapter as any).postEphemeral = postEphemeral;
        const click = (actionId: string) =>
          (channels.sdk as any).processAction({
            ...makeActionEvent(adapter, actionId),
            thread: { id: 'channel-1:thread-1', channelId: 'channel-1', isDM: false },
          });
        return { adapter, channels, click, dispatchApproval, dispatchDecline, postEphemeral };
      }

      it.each([
        ['tool_approve:tool-call-1', 'Approved'],
        ['tool_deny:tool-call-1', 'Denied'],
      ])('never edits a requester-only %s message onto a card everyone sees', async (action, defaultText) => {
        const toolDisplay = (event: any) =>
          event.kind === 'approved' || event.kind === 'denied'
            ? { kind: 'post', message: 'PRIVATE', visibility: 'requester' }
            : undefined;
        const { adapter, click, postEphemeral } = await setup(toolDisplay);

        await click(action);

        const edited = adapter.editMessage.mock.calls[0]![2];
        expect(JSON.stringify(edited)).toContain(defaultText);
        expect(JSON.stringify(edited)).not.toContain('PRIVATE');
        expect(postEphemeral).toHaveBeenCalledWith('channel-1:thread-1', 'clicker-1', 'PRIVATE', {
          fallbackToDM: false,
        });
      });

      it('sends a requester-only message to the person who asked, not another clicker', async () => {
        const toolDisplay = (event: any) =>
          event.kind === 'approved' ? { kind: 'post', message: 'PRIVATE', visibility: 'requester' } : undefined;
        const { channels, click, postEphemeral } = await setup(toolDisplay);
        (channels as any).pendingApprovalCards.get('tool-call-1').requesterId = 'alice';

        await click('tool_approve:tool-call-1');

        expect(postEphemeral).toHaveBeenCalledWith('channel-1:thread-1', 'alice', 'PRIVATE', { fallbackToDM: false });
      });

      it('shows a requester-only message on the card where the platform has no ephemeral messages', async () => {
        const toolDisplay = (event: any) =>
          event.kind === 'approved' ? { kind: 'post', message: 'PRIVATE', visibility: 'requester' } : undefined;
        const { adapter, click } = await setup(toolDisplay);
        delete (adapter as any).postEphemeral;

        await click('tool_approve:tool-call-1');

        expect(adapter.editMessage).toHaveBeenCalledWith('channel-1:thread-1', 'card-1', 'PRIVATE');
      });

      it('settles the card with the default text when the private send fails', async () => {
        const toolDisplay = (event: any) =>
          event.kind === 'approved' ? { kind: 'post', message: 'PRIVATE', visibility: 'requester' } : undefined;
        const { adapter, click, postEphemeral } = await setup(toolDisplay);
        postEphemeral.mockRejectedValueOnce(new Error('slack down'));

        await click('tool_approve:tool-call-1');

        const edited = JSON.stringify(adapter.editMessage.mock.calls[0]![2]);
        expect(edited).toContain('Approved');
        expect(edited).not.toContain('PRIVATE');
      });

      it('edits a requester-only message onto a card that was already private', async () => {
        const toolDisplay = (event: any) =>
          event.kind === 'approved' ? { kind: 'post', message: 'PRIVATE', visibility: 'requester' } : undefined;
        const { adapter, channels, click, postEphemeral } = await setup(toolDisplay);
        (channels as any).pendingApprovalCards.get('tool-call-1').private = true;

        await click('tool_approve:tool-call-1');

        expect(adapter.editMessage).toHaveBeenCalledWith('channel-1:thread-1', 'card-1', 'PRIVATE');
        expect(postEphemeral).not.toHaveBeenCalled();
      });

      it('edits the card with the renderer output on approve', async () => {
        const toolDisplay = vi.fn((event: any) =>
          event.kind === 'approved' ? { kind: 'post', message: 'Onaylandı' } : undefined,
        );
        const { adapter, click, dispatchApproval } = await setup(toolDisplay);

        await click('tool_approve:tool-call-1');

        expect(toolDisplay).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: 'approved',
            toolCallId: 'tool-call-1',
            toolName: 'deleteCustomerTool',
            args: { id: 'c-1' },
          }),
          { mode: 'static', platform: 'slack' },
        );
        expect(adapter.editMessage).toHaveBeenCalledWith('channel-1:thread-1', 'card-1', 'Onaylandı');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('passes byUser on approve (#27093)', async () => {
        const toolDisplay = vi.fn((event: any) =>
          event.kind === 'approved' ? { kind: 'post', message: `Onaylandı: ${event.byUser}` } : undefined,
        );
        const { adapter, click, dispatchApproval } = await setup(toolDisplay);

        await click('tool_approve:tool-call-1');

        expect(toolDisplay).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'approved', byUser: 'Clicker' }),
          expect.anything(),
        );
        expect(adapter.editMessage).toHaveBeenCalledWith('channel-1:thread-1', 'card-1', 'Onaylandı: Clicker');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('passes byUser as undefined when approved in a DM (#27093)', async () => {
        const toolDisplay = vi.fn(() => undefined);
        const { click } = await setup(toolDisplay, true);

        await click('tool_approve:tool-call-1');

        expect(toolDisplay).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'approved', byUser: undefined }),
          expect.anything(),
        );
      });

      it('shows the approving user on the default approved card (#27093)', async () => {
        const { adapter, click } = await setup(() => undefined);

        await click('tool_approve:tool-call-1');

        expect(JSON.stringify(adapter.editMessage.mock.calls[0]![2])).toContain('Approved by Clicker');
      });

      it('edits the card with the renderer output on deny and passes byUser', async () => {
        const toolDisplay = vi.fn((event: any) =>
          event.kind === 'denied' ? { kind: 'post', message: `Reddedildi: ${event.byUser}` } : undefined,
        );
        const { adapter, click, dispatchDecline } = await setup(toolDisplay);

        await click('tool_deny:tool-call-1');

        expect(toolDisplay).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'denied', byUser: 'Clicker' }),
          expect.anything(),
        );
        expect(adapter.editMessage).toHaveBeenCalledWith('channel-1:thread-1', 'card-1', 'Reddedildi: Clicker');
        expect(dispatchDecline).toHaveBeenCalledTimes(1);
      });

      it('passes byUser as undefined when denied in a DM', async () => {
        const toolDisplay = vi.fn(() => undefined);
        const { click } = await setup(toolDisplay, true);

        await click('tool_deny:tool-call-1');

        expect(toolDisplay).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'denied', byUser: undefined }),
          expect.anything(),
        );
      });

      const fallbackRenderers: [string, (event: any) => any][] = [
        ['returns undefined', () => undefined],
        ['returns a blank message', () => ({ kind: 'post', message: '  ' })],
        [
          'throws',
          () => {
            throw new Error('boom');
          },
        ],
      ];

      describe.each([
        ['approve', 'tool_approve:tool-call-1', 'Approved', 'dispatchApproval'],
        ['deny', 'tool_deny:tool-call-1', 'Denied', 'dispatchDecline'],
      ] as const)('on %s', (_action, actionId, expected, dispatchKey) => {
        it.each(fallbackRenderers)(
          'falls back to the default card when the renderer %s',
          async (_label, toolDisplay) => {
            const ctx = await setup(toolDisplay);

            await ctx.click(actionId);

            expect(ctx.adapter.editMessage).toHaveBeenCalledTimes(1);
            const message = ctx.adapter.editMessage.mock.calls[0]![2];
            expect(typeof message === 'string' ? message.trim() : message).toBeTruthy();
            expect(JSON.stringify(message)).toContain(expected);
            expect(ctx[dispatchKey]).toHaveBeenCalledTimes(1);
          },
        );
      });
    });

    describe('approval requester check', () => {
      // `'default'` leaves `toolApprovers` unset.
      async function setup(
        record: Partial<PendingApprovalRecord>,
        mastra = makeMastra(),
        approvers: 'requester' | 'anyone' | 'default' = 'requester',
      ) {
        const adapter = createMockAdapter('discord');
        const toolApprovers = approvers === 'default' ? undefined : approvers;
        const channels = new AgentChannels({ adapters: { discord: { adapter, toolApprovers } } });
        channels.__setAgent(mockAgent);
        const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        channels.__setLogger(logger as any);
        await channels.initialize(mastra);
        (channels as any).findThreadMapping = vi
          .fn()
          .mockResolvedValue({ thread: { id: 'mastra-thread-1', resourceId: 'resource-1' } });
        (channels as any).pendingApprovalCards.set('tool-call-1', {
          runId: 'run-1',
          toolName: 'lookup',
          args: {},
          ...record,
        });
        const dispatchApproval = vi.fn().mockResolvedValue(undefined);
        const dispatchDecline = vi.fn().mockResolvedValue(undefined);
        (channels as any).dispatchApproval = dispatchApproval;
        (channels as any).dispatchDecline = dispatchDecline;
        (adapter as any).postEphemeral = vi
          .fn()
          .mockResolvedValue({ id: 'e1', threadId: 'channel-1:thread-1', raw: {} });
        const click = (actionId: string, userId: string, value?: string) =>
          (channels.sdk as any).processAction({
            ...makeActionEvent(adapter, actionId),
            user: { userId, userName: userId, fullName: userId },
            thread: { id: 'channel-1:thread-1', channelId: 'channel-1', isDM: false },
            value,
          });
        return { adapter, channels, logger, dispatchApproval, dispatchDecline, click };
      }

      it('ignores approve and decline clicks from a user other than the requester', async () => {
        const { adapter, logger, dispatchApproval, dispatchDecline, click } = await setup({ requesterId: 'alice' });

        await click('tool_approve:tool-call-1', 'mallory');
        await click('tool_deny:tool-call-1', 'mallory');

        expect(dispatchApproval).not.toHaveBeenCalled();
        expect(dispatchDecline).not.toHaveBeenCalled();
        expect(adapter.editMessage).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('only alice may answer'), expect.anything());
      });

      it.each([
        ['tool_approve:tool-call-1', 'dispatchApproval'],
        ['tool_deny:tool-call-1', 'dispatchDecline'],
      ] as const)('lets another channel member %s when configured', async (action, dispatch) => {
        const ctx = await setup({ requesterId: 'alice' }, makeMastra(), 'anyone');
        await ctx.click(action, 'bob');
        expect(ctx[dispatch]).toHaveBeenCalledTimes(1);
      });

      it('keeps thread mapping required with channel-wide approvers', async () => {
        const { channels, adapter, dispatchApproval, dispatchDecline, click } = await setup(
          { requesterId: 'alice' },
          makeMastra(),
          'anyone',
        );
        (channels as any).findThreadMapping = vi.fn().mockResolvedValue({ thread: undefined });

        await click('tool_approve:tool-call-1', 'bob');
        await click('tool_deny:tool-call-1', 'bob');

        expect(dispatchApproval).not.toHaveBeenCalled();
        expect(dispatchDecline).not.toHaveBeenCalled();
        expect(adapter.editMessage).not.toHaveBeenCalled();
      });

      it('leaves a tool call this instance never saw to core with channel-wide approvers', async () => {
        const { dispatchApproval, click } = await setup({ requesterId: 'alice' }, makeMastra(), 'anyone');

        await click('tool_approve:unknown-call', 'bob');

        // `sendToolApproval` finds the run waiting on it, or refuses the click.
        expect(dispatchApproval).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: 'unknown-call' }));
      });

      it('names the tool from the card a click came from when this instance never saw it', async () => {
        const { adapter, click } = await setup({}, makeMastra(), 'anyone');
        const card = JSON.parse(JSON.stringify(formatToolApproval('refund', 'order 42', 'other-call', true)));
        const approve = card.children.at(-1).children[0];

        await click('tool_approve:other-call', 'bob', approve.value);

        const edited = JSON.stringify(adapter.editMessage.mock.calls[0]![2]);
        expect(edited).toContain('refund');
        expect(edited).toContain('order 42');
      });

      it.each([
        ['tool_approve:tool-call-1', 'dispatchApproval'],
        ['tool_deny:tool-call-1', 'dispatchDecline'],
      ] as const)(
        'resumes the run for the clicker when another instance posted the card (%s)',
        async (action, dispatch) => {
          const ctx = await setup({}, makeMastra(), 'anyone');

          await ctx.click(action, 'bob');

          const { requestContext } = ctx[dispatch].mock.calls[0]![0];
          expect(requestContext.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY).requesterId).toBe('bob');
        },
      );

      it('resumes the run for the requester, not another clicker', async () => {
        const { dispatchApproval, click } = await setup({ requesterId: 'alice' }, makeMastra(), 'anyone');

        await click('tool_approve:tool-call-1', 'bob');

        const { requestContext } = dispatchApproval.mock.calls[0]![0];
        expect(requestContext.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY).requesterId).toBe('alice');
      });

      it.each([
        ['tool_approve:tool-call-1', 'dispatchApproval'],
        ['tool_deny:tool-call-1', 'dispatchDecline'],
      ] as const)('lets only the requester %s a requester-only card everyone can see', async (action, dispatch) => {
        const ctx = await setup({ requesterId: 'alice', requesterOnly: true, private: false }, makeMastra(), 'default');

        await ctx.click(action, 'bob');
        expect(ctx[dispatch]).not.toHaveBeenCalled();
        // Bob is told, privately, whose answer the card waits on.
        expect(ctx.adapter.postEphemeral).toHaveBeenCalledWith(
          'channel-1:thread-1',
          'bob',
          { markdown: expect.stringContaining('Waiting on') },
          { fallbackToDM: true },
        );

        await ctx.click(action, 'alice');
        expect(ctx[dispatch]).toHaveBeenCalledTimes(1);
      });

      it('lets anyone answer by default', async () => {
        const { dispatchApproval, click } = await setup({ requesterId: 'alice' }, makeMastra(), 'default');

        await click('tool_approve:tool-call-1', 'bob');

        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('does not resolve an approval when the action id has a suffix after the tool call id', async () => {
        const { dispatchApproval, dispatchDecline, click } = await setup({ requesterId: 'alice' });

        await click('tool_approve:tool-call-1:extra', 'alice');
        await click('tool_deny:tool-call-1:extra', 'alice');

        expect(dispatchApproval).not.toHaveBeenCalled();
        expect(dispatchDecline).not.toHaveBeenCalled();
      });

      it('resolves an approval when the tool call id contains a colon', async () => {
        const ctx = await setup({ requesterId: 'alice' });
        (ctx.channels as any).pendingApprovalCards.set('call:1', {
          runId: 'run-2',
          toolName: 'lookup',
          args: {},
          requesterId: 'alice',
        });

        await ctx.click('tool_approve:call:1', 'alice');

        expect(ctx.dispatchApproval).toHaveBeenCalledTimes(1);
        expect(ctx.dispatchApproval).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: 'call:1' }));
      });

      it('lets the requester approve', async () => {
        const { dispatchApproval, click } = await setup({ requesterId: 'alice' });
        await click('tool_approve:tool-call-1', 'alice');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('checks the requester when the approval is recovered from stored messages', async () => {
        const messages = [
          {
            role: 'assistant',
            content: {
              metadata: {
                pendingToolApprovals: {
                  lookup: { toolCallId: 'tool-call-1', runId: 'run-1', toolName: 'lookup', args: {} },
                },
              },
            },
          },
          {
            role: 'user',
            content: {
              providerMetadata: { mastra: { channels: { discord: { author: { userId: 'alice' } } } } },
            },
          },
        ];
        const { channels, dispatchApproval, click } = await setup({}, {
          getStorage: () => ({ getStore: async () => ({ listMessages: async () => ({ messages }) }) }),
          getServer: () => null,
          getLogger: () => noopLogger,
        } as any);
        (channels as any).pendingApprovalCards.clear();

        await click('tool_approve:tool-call-1', 'mallory');
        expect(dispatchApproval).not.toHaveBeenCalled();

        await click('tool_approve:tool-call-1', 'alice');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('ignores all clicks when stored messages cannot identify a single requester', async () => {
        const author = (userId: string) => ({
          role: 'user',
          content: { providerMetadata: { mastra: { channels: { discord: { author: { userId } } } } } },
        });
        const messages = [
          {
            role: 'assistant',
            content: {
              metadata: {
                pendingToolApprovals: {
                  lookup: { toolCallId: 'tool-call-1', runId: 'run-1', toolName: 'lookup', args: {} },
                },
              },
            },
          },
          author('bob'),
          author('alice'),
        ];
        const { channels, dispatchApproval, click } = await setup({}, {
          getStorage: () => ({ getStore: async () => ({ listMessages: async () => ({ messages }) }) }),
          getServer: () => null,
          getLogger: () => noopLogger,
        } as any);
        (channels as any).pendingApprovalCards.clear();

        await click('tool_approve:tool-call-1', 'bob');
        await click('tool_approve:tool-call-1', 'alice');
        expect(dispatchApproval).not.toHaveBeenCalled();
      });

      it('lets a channel member approve after restart when the requester is ambiguous and anyone is enabled', async () => {
        const author = (userId: string) => ({
          role: 'user',
          content: { providerMetadata: { mastra: { channels: { discord: { author: { userId } } } } } },
        });
        const messages = [
          {
            role: 'assistant',
            content: {
              metadata: {
                pendingToolApprovals: {
                  lookup: { toolCallId: 'tool-call-1', runId: 'run-1', toolName: 'lookup', args: {} },
                },
              },
            },
          },
          author('bob'),
          author('alice'),
        ];
        const mastra = {
          getStorage: () => ({ getStore: async () => ({ listMessages: async () => ({ messages }) }) }),
          getServer: () => null,
          getLogger: () => noopLogger,
        } as any;
        const { channels, dispatchApproval, click } = await setup({}, mastra, 'anyone');
        (channels as any).pendingApprovalCards.clear();
        await click('tool_approve:tool-call-1', 'charlie');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('keeps a stashed requester when the run id is recovered from stored messages', async () => {
        const author = (userId: string) => ({
          role: 'user',
          content: { providerMetadata: { mastra: { channels: { discord: { author: { userId } } } } } },
        });
        const messages = [
          {
            role: 'assistant',
            content: {
              metadata: {
                pendingToolApprovals: {
                  lookup: { toolCallId: 'tool-call-1', runId: 'run-1', toolName: 'lookup', args: {} },
                },
              },
            },
          },
          // History names one author, so the request is clear; who asked comes from the card.
          author('carol'),
        ];
        const { dispatchApproval, click } = await setup({ requesterId: 'alice' }, {
          getStorage: () => ({ getStore: async () => ({ listMessages: async () => ({ messages }) }) }),
          getServer: () => null,
          getLogger: () => noopLogger,
        } as any);

        await click('tool_approve:tool-call-1', 'bob');
        await click('tool_approve:tool-call-1', 'carol');
        expect(dispatchApproval).not.toHaveBeenCalled();
        await click('tool_approve:tool-call-1', 'alice');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      // Persisted turn metadata for a card this instance stashed without a
      // requester: the shape a run that rebuilt its render context from the
      // thread produces, since it has no inbound author to close over.
      const rebuiltContextMessages = (authors: string[]) => [
        {
          role: 'assistant',
          content: {
            metadata: {
              pendingToolApprovals: {
                lookup: { toolCallId: 'tool-call-1', runId: 'run-1', toolName: 'lookup', args: {} },
              },
            },
          },
        },
        ...authors.map(userId => ({
          role: 'user',
          content: { providerMetadata: { mastra: { channels: { discord: { author: { userId } } } } } },
        })),
      ];
      const mastraWith = (messages: unknown[]) =>
        ({
          getStorage: () => ({ getStore: async () => ({ listMessages: async () => ({ messages }) }) }),
          getServer: () => null,
          getLogger: () => noopLogger,
        }) as any;

      it.each([
        ['approve', 'tool_approve:tool-call-1', 'dispatchApproval'],
        ['deny', 'tool_deny:tool-call-1', 'dispatchDecline'],
      ] as const)(
        'checks the requester of a card posted through a rebuilt render context (%s)',
        async (_action, actionId, dispatchKey) => {
          const ctx = await setup({}, mastraWith(rebuiltContextMessages(['alice'])));

          await ctx.click(actionId, 'mallory');
          expect(ctx[dispatchKey]).not.toHaveBeenCalled();

          await ctx.click(actionId, 'alice');
          expect(ctx[dispatchKey]).toHaveBeenCalledTimes(1);
          // The stash still owns the run target, since it is keyed by the tool call.
          expect(ctx[dispatchKey]).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1' }));
        },
      );

      it('keeps a rebuilt-context card closed when the persisted authors are ambiguous', async () => {
        const { dispatchApproval, click } = await setup({}, mastraWith(rebuiltContextMessages(['bob', 'alice'])));

        await click('tool_approve:tool-call-1', 'bob');
        await click('tool_approve:tool-call-1', 'alice');
        expect(dispatchApproval).not.toHaveBeenCalled();
      });

      it('lets a channel member answer a rebuilt-context card when anyone is enabled', async () => {
        const { dispatchApproval, click } = await setup(
          {},
          mastraWith(rebuiltContextMessages(['bob', 'alice'])),
          'anyone',
        );

        await click('tool_approve:tool-call-1', 'charlie');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('keeps the permissive behavior when no requester was recorded', async () => {
        const { dispatchApproval, click } = await setup({});
        await click('tool_approve:tool-call-1', 'mallory');
        expect(dispatchApproval).toHaveBeenCalledTimes(1);
      });

      it('stamps the requester onto approval records posted through the render context', async () => {
        const { channels } = await setup({});
        const ctx = (channels as any)._buildRenderContext(
          { id: 'channel-1:thread-1', channelId: 'channel-1' },
          'discord',
          { requesterId: 'alice' },
        );
        ctx.onApprovalPosted('tool-call-2', { displayName: 'x', argsSummary: '', startedAt: 0 });
        expect((channels as any).pendingApprovalCards.get('tool-call-2').requesterId).toBe('alice');
      });
    });

    it('does not register action handling when disabled', async () => {
      const chatMod = await getChatModule();
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onAction');
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onAction: false },
      });
      channels.__setAgent(mockAgent);

      try {
        await channels.initialize(makeMastra());
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('message routing', () => {
    it('routes inbound channel messages through sendMessage with channel metadata', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: 'hello from discord',
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        {
          contents: 'hello from discord',
          attributes: {
            platform: 'discord',
            messageId: 'message-1',
            authorName: 'Tyler Barnes',
            authorId: 'user-1',
            authorMention: '<@user-1>',
          },
          providerOptions: {
            mastra: {
              channels: {
                discord: {
                  messageId: 'message-1',
                  author: {
                    userId: 'user-1',
                    userName: 'tyler',
                    fullName: 'Tyler Barnes',
                    mention: '<@user-1>',
                  },
                },
              },
            },
          },
        },
        expect.objectContaining({
          resourceId: 'discord:user-1',
          threadId: expect.any(String),
          ifIdle: expect.objectContaining({
            behavior: 'wake',
            streamOptions: expect.objectContaining({
              requestContext: expect.any(Object),
              memory: expect.objectContaining({ resource: 'discord:user-1' }),
              // The channel posts background results from this run, so it waits for them.
              untilIdle: true,
            }),
          }),
        }),
      );
    });

    it('marks a message that mentions the bot so the model knows to answer it', async () => {
      const mockMastra = {
        getStorage: () => ({ getStore: () => new InMemoryMemory({ db: new InMemoryDB() }) }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;
      await agentChannels.initialize(mockMastra);

      const send = async (id: string, isMention: boolean) => {
        const chatThread = {
          id: `channel-1:${id}`,
          channelId: 'channel-1',
          isDM: false,
          adapter: agentChannels.adapters.discord,
          isSubscribed: vi.fn().mockResolvedValue(true),
          subscribe: vi.fn().mockResolvedValue(undefined),
          mentionUser: vi.fn((userId: string) => `<@${userId}>`),
          messages: (async function* () {})(),
        } as any;
        const message = {
          id,
          text: 'found a bug, brb with details',
          isMention,
          author: { userId: 'user-1', userName: 'paul' },
          attachments: [],
        } as any;
        await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());
        return mockAgent.sendMessage.mock.calls.at(-1)![0].attributes;
      };

      expect(await send('mentioned', true)).toMatchObject({ mentioned: 'true' });
      expect(await send('not-mentioned', false)).not.toHaveProperty('mentioned');
    });

    describe('bot display name (#25603)', () => {
      async function sendAndGetChannel(channels: AgentChannels, mockMastra: any, messageId: string) {
        const chatThread = {
          id: 'channel-1:thread-1',
          channelId: 'channel-1',
          isDM: false,
          adapter: channels.adapters.slack,
          isSubscribed: vi.fn().mockResolvedValue(true),
          subscribe: vi.fn().mockResolvedValue(undefined),
          mentionUser: vi.fn((userId: string) => `<@${userId}>`),
          messages: (async function* () {})(),
        } as any;
        const message = {
          id: messageId,
          text: '@helper say hi',
          author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
          attachments: [],
        } as any;
        mockAgent.sendMessage.mockClear();
        await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());
        expect(mockAgent.sendMessage).toHaveBeenCalledTimes(1);
        const options = mockAgent.sendMessage.mock.calls[0]![1];
        return options.ifIdle.streamOptions.requestContext.get('channel');
      }

      async function setup(adapterOverrides: Record<string, unknown>) {
        const adapter = Object.assign(createMockAdapter('slack'), {
          userName: 'acme-bot',
          botUserId: 'UBOT',
          ...adapterOverrides,
        });
        const channels = new AgentChannels({ adapters: { slack: adapter } });
        channels.__setAgent(mockAgent);
        channels.__setLogger({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any);
        const memoryStore = new InMemoryMemory({ db: new InMemoryDB() });
        const mockMastra = {
          getStorage: () => ({ getStore: () => memoryStore }),
          getServer: () => null,
          getLogger: () => noopLogger,
        } as any;
        await channels.initialize(mockMastra);
        return { channels, mockMastra };
      }

      it('adds the current display name from adapter.getUser and resolves it once', async () => {
        const getUser = vi
          .fn()
          .mockResolvedValue({ userId: 'UBOT', userName: 'helper', fullName: 'Helper', isBot: true });
        const { channels, mockMastra } = await setup({ getUser });

        const first = await sendAndGetChannel(channels, mockMastra, 'message-1');
        expect(first).toMatchObject({
          botUserId: 'UBOT',
          botUserName: 'acme-bot',
          botDisplayName: 'helper',
          botMention: '<@UBOT>',
        });

        const second = await sendAndGetChannel(channels, mockMastra, 'message-2');
        expect(second.botDisplayName).toBe('helper');
        expect(getUser).toHaveBeenCalledTimes(1);
        expect(getUser).toHaveBeenCalledWith('UBOT');
      });

      it('omits the display name when it matches the adapter userName', async () => {
        const getUser = vi.fn().mockResolvedValue({ userId: 'UBOT', userName: 'acme-bot', fullName: '', isBot: true });
        const { channels, mockMastra } = await setup({ getUser });

        const channel = await sendAndGetChannel(channels, mockMastra, 'message-1');
        expect(channel.botUserName).toBe('acme-bot');
        expect(channel).not.toHaveProperty('botDisplayName');
      });

      it('omits the display name when the adapter has no getUser', async () => {
        const { channels, mockMastra } = await setup({});

        const channel = await sendAndGetChannel(channels, mockMastra, 'message-1');
        expect(channel.botUserName).toBe('acme-bot');
        expect(channel).not.toHaveProperty('botDisplayName');
      });

      it('still processes the message when getUser fails and retries on the next event', async () => {
        const getUser = vi
          .fn()
          .mockRejectedValueOnce(new Error('users.info failed'))
          .mockResolvedValueOnce({ userId: 'UBOT', userName: 'helper', fullName: 'Helper', isBot: true });
        const { channels, mockMastra } = await setup({ getUser });

        const first = await sendAndGetChannel(channels, mockMastra, 'message-1');
        expect(first).not.toHaveProperty('botDisplayName');

        const second = await sendAndGetChannel(channels, mockMastra, 'message-2');
        expect(second.botDisplayName).toBe('helper');
        expect(getUser).toHaveBeenCalledTimes(2);
      });

      it('retries on the next event when getUser resolves to null', async () => {
        const getUser = vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ userId: 'UBOT', userName: 'helper', fullName: 'Helper', isBot: true });
        const { channels, mockMastra } = await setup({ getUser });

        const first = await sendAndGetChannel(channels, mockMastra, 'message-1');
        expect(first).not.toHaveProperty('botDisplayName');

        const second = await sendAndGetChannel(channels, mockMastra, 'message-2');
        expect(second.botDisplayName).toBe('helper');
        expect(getUser).toHaveBeenCalledTimes(2);
      });

      it('resolves each bot identity separately when one adapter serves several installations', async () => {
        const names: Record<string, string> = { UBOT_A: 'helper-a', UBOT_B: 'helper-b' };
        const getUser = vi.fn(async (userId: string) => ({
          userId,
          userName: names[userId]!,
          fullName: names[userId]!,
          isBot: true,
        }));
        const { channels, mockMastra } = await setup({ getUser, botUserId: 'UBOT_A' });
        const adapter = channels.adapters.slack as any;

        const a1 = await sendAndGetChannel(channels, mockMastra, 'message-1');
        adapter.botUserId = 'UBOT_B';
        const b1 = await sendAndGetChannel(channels, mockMastra, 'message-2');
        adapter.botUserId = 'UBOT_A';
        const a2 = await sendAndGetChannel(channels, mockMastra, 'message-3');
        adapter.botUserId = 'UBOT_B';
        const b2 = await sendAndGetChannel(channels, mockMastra, 'message-4');

        expect([a1, a2].map(c => [c.botUserId, c.botDisplayName])).toEqual([
          ['UBOT_A', 'helper-a'],
          ['UBOT_A', 'helper-a'],
        ]);
        expect([b1, b2].map(c => [c.botUserId, c.botDisplayName])).toEqual([
          ['UBOT_B', 'helper-b'],
          ['UBOT_B', 'helper-b'],
        ]);
        expect(getUser.mock.calls).toEqual([['UBOT_A'], ['UBOT_B']]);
      });
    });

    describe('suspended tool auto-resume', () => {
      async function dispatch(channels: AgentChannels, platform: string) {
        const memoryStore = new InMemoryMemory({ db: new InMemoryDB() });
        const mockMastra = {
          getStorage: () => ({ getStore: () => memoryStore }),
          getServer: () => null,
          getLogger: () => noopLogger,
        } as any;
        await channels.initialize(mockMastra);
        const chatThread = {
          id: 'channel-1:thread-1',
          channelId: 'channel-1',
          isDM: true,
          adapter: channels.adapters[platform],
          isSubscribed: vi.fn().mockResolvedValue(true),
          subscribe: vi.fn().mockResolvedValue(undefined),
          mentionUser: vi.fn((userId: string) => `<@${userId}>`),
          messages: (async function* () {})(),
        } as any;
        const message = {
          id: 'message-1',
          text: 'hi',
          author: { userId: 'user-1', userName: 'u', fullName: 'U' },
          attachments: [],
        } as any;
        await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());
        return mockAgent.sendMessage.mock.calls[0][1].ifIdle.streamOptions;
      }

      function channelsWith(platform: string, config: Record<string, unknown>) {
        const channels = new AgentChannels({
          adapters: { [platform]: { adapter: createMockAdapter(platform), ...config } },
        } as any);
        channels.__setAgent(mockAgent);
        return channels;
      }

      it("auto-resumes with toolDisplay 'hidden' on a platform without approval buttons", async () => {
        const streamOptions = await dispatch(channelsWith('imessage', { toolDisplay: 'hidden' }), 'imessage');
        expect(streamOptions.autoResumeSuspendedTools).toBe(true);
      });

      it("keeps approval flow with toolDisplay 'hidden' on Slack", async () => {
        const streamOptions = await dispatch(channelsWith('slack', { toolDisplay: 'hidden' }), 'slack');
        expect('autoResumeSuspendedTools' in streamOptions).toBe(false);
      });

      it('honors an explicit approvalButtons override', async () => {
        const streamOptions = await dispatch(
          channelsWith('custom', { toolDisplay: 'hidden', approvalButtons: true }),
          'custom',
        );
        expect('autoResumeSuspendedTools' in streamOptions).toBe(false);
      });

      it("auto-resumes with toolDisplay 'text'", async () => {
        const streamOptions = await dispatch(channelsWith('slack', { toolDisplay: 'text' }), 'slack');
        expect(streamOptions.autoResumeSuspendedTools).toBe(true);
      });

      it('warns when an inbound message does not wake a run', async () => {
        const logger = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() } as any;
        const channels = channelsWith('slack', {});
        channels.__setLogger(logger);
        mockAgent.sendMessage.mockReturnValueOnce({ accepted: Promise.resolve({ action: 'persist' }) });
        await dispatch(channels, 'slack');
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('did not start a run (action: persist)'),
          expect.anything(),
        );
      });
    });

    it('skips messages with no text and no attachments', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: true,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      // Shape of a read receipt lifted into a Message by the iMessage adapter.
      const message = {
        id: 'spc-msg-abc:read:1004514015',
        text: '',
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).not.toHaveBeenCalled();
    });

    it('runs on an attachment-only message with no text', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: true,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: '',
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [{ type: 'image', mimeType: 'image/png', url: 'https://cdn.example.com/a.png' }],
      } as any;

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('runs on a Slack block-only message and passes the block text to the agent', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: true,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: '',
        formatted: { type: 'root', children: [] },
        raw: {
          blocks: [
            {
              type: 'section',
              text: { type: 'mrkdwn', text: 'Deploy failed: <https://ci.example.com/runs/9|run 9>' },
            },
          ],
        },
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockAgent.sendMessage.mock.calls[0])).toContain(
        'Deploy failed: [run 9](https://ci.example.com/runs/9)',
      );
    });

    it.each([
      ['slack', '<@U123|Name> can you look?'],
      ['discord', '@Name can you look?'],
    ])('restores Slack mention ids in the agent text (%s)', async (platform, expected) => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);
      await (agentChannels as any).stateAdapter.set('slack:user:U123', { displayName: 'Name' });

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: true,
        adapter: (agentChannels.adapters as any)[platform],
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: '@Name can you look?',
        raw: { event: { text: '<@U123> can you look?' } },
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).toHaveBeenCalledTimes(1);
      const sent = JSON.stringify(mockAgent.sendMessage.mock.calls[0]);
      expect(sent).toContain(JSON.stringify(expected).slice(1, -1));
      if (platform !== 'slack') expect(sent).not.toContain('<@U123|Name>');
    });

    it('consumes the run stream when the signal outcome is `wake`', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      const consumeStream = vi.fn().mockResolvedValue(undefined);
      mockAgent.sendMessage.mockReturnValueOnce({
        accepted: Promise.resolve({ action: 'wake', runId: 'run-1', output: { consumeStream } }),
      });

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: 'hello',
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(consumeStream).toHaveBeenCalledTimes(1);
    });

    it('does not consume a stream when the signal outcome is not `wake`', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      // Stub resolves the outcome to `deliver` (signal handed off) with a consumeStream spy.
      const consumeStream = vi.fn().mockResolvedValue(undefined);
      mockAgent.sendMessage.mockReturnValueOnce({
        accepted: Promise.resolve({ action: 'deliver', runId: 'run-1', output: { consumeStream } }),
      });

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: 'hello',
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await expect(
        (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext()),
      ).resolves.not.toThrow();
      expect(consumeStream).not.toHaveBeenCalled();
    });

    it('surfaces a stream-setup rejection instead of treating the message as sent', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      // `accepted` rejects when the agent throws before the run starts
      // (workspace, instructions, tools, model resolution).
      mockAgent.sendMessage.mockReturnValueOnce({
        accepted: Promise.reject(new Error('instructions resolution failed')),
      });

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: 'hello',
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await expect(
        (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext()),
      ).rejects.toThrow('instructions resolution failed');
    });

    it('keeps a consume failure on an already-started run at debug', async () => {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      const mockMastra = {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;

      await agentChannels.initialize(mockMastra);

      const consumeStream = vi.fn().mockRejectedValue(new Error('mid-run failure'));
      mockAgent.sendMessage.mockReturnValueOnce({
        accepted: Promise.resolve({ action: 'wake', runId: 'run-1', output: { consumeStream } }),
      });

      const chatThread = {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: agentChannels.adapters.discord,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
      } as any;
      const message = {
        id: 'message-1',
        text: 'hello',
        author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
        attachments: [],
      } as any;

      await expect(
        (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext()),
      ).resolves.not.toThrow();
      expect(consumeStream).toHaveBeenCalledTimes(1);
    });
  });

  describe('resolveResourceId', () => {
    function makeChatThread(overrides: Record<string, unknown> = {}) {
      return {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: undefined as any, // set per-test from the channels instance
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
        ...overrides,
      } as any;
    }

    const message = {
      id: 'message-1',
      text: 'hi',
      author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
      attachments: [],
    } as any;

    function makeMastra() {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      return {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;
    }

    it('uses the default `${platform}:${author.userId}` when no resolver is set', async () => {
      const mockMastra = makeMastra();
      await agentChannels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: agentChannels.adapters.discord });

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          resourceId: 'discord:user-1',
          ifIdle: expect.objectContaining({
            streamOptions: expect.objectContaining({
              memory: expect.objectContaining({ resource: 'discord:user-1' }),
            }),
          }),
        }),
      );
    });

    it('uses the resolver return value as the new thread resourceId (DM uses bare SSO id)', async () => {
      const resolveResourceId = vi.fn(async () => 'sso-user-42');
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveResourceId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: channels.adapters.discord, isDM: true });

      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(resolveResourceId).toHaveBeenCalledWith(
        expect.objectContaining({
          platform: 'discord',
          thread: chatThread,
          message,
          defaultResourceId: 'discord:user-1',
        }),
      );
      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          resourceId: 'sso-user-42',
          ifIdle: expect.objectContaining({
            streamOptions: expect.objectContaining({
              memory: expect.objectContaining({ resource: 'sso-user-42' }),
            }),
          }),
        }),
      );
    });

    it('scopes a group chat to its channelId while keeping the sender as actor', async () => {
      const resolveResourceId = vi.fn(async ({ thread, defaultResourceId }: any) =>
        thread.isDM ? defaultResourceId : thread.channelId,
      );
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveResourceId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: channels.adapters.discord, isDM: false });

      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        // actor identity stays the sender
        expect.objectContaining({
          attributes: expect.objectContaining({ authorId: 'user-1' }),
        }),
        // memory owner is the group/channel
        expect.objectContaining({
          resourceId: 'channel-1',
          ifIdle: expect.objectContaining({
            streamOptions: expect.objectContaining({
              memory: expect.objectContaining({ resource: 'channel-1' }),
            }),
          }),
        }),
      );
    });

    it('returning defaultResourceId keeps the built-in behavior', async () => {
      const resolveResourceId = vi.fn(async ({ defaultResourceId }: any) => defaultResourceId);
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveResourceId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: channels.adapters.discord });

      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ resourceId: 'discord:user-1' }),
      );
    });

    it('does not run the resolver when reusing an existing thread (keeps stored owner)', async () => {
      const resolveResourceId = vi.fn(async () => 'should-not-be-used');
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveResourceId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);

      // Pre-create the mastra thread with a fixed owner, using the same channel metadata
      // the handler queries on, so getOrCreateThread reuses it instead of creating a new one.
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      await memoryStore.saveThread({
        thread: {
          id: 'pre-existing',
          title: 'discord conversation',
          resourceId: 'original-owner',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {
            channel_platform: 'discord',
            channel_externalThreadId: 'channel-1:thread-1',
            channel_externalChannelId: 'channel-1',
          },
        },
      });

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      // The reused thread's stored owner drives memory, and the resolver is never
      // called; existing conversations don't depend on the resolver being available.
      expect(resolveResourceId).not.toHaveBeenCalled();
      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          resourceId: 'original-owner',
          ifIdle: expect.objectContaining({
            streamOptions: expect.objectContaining({
              memory: expect.objectContaining({ resource: 'original-owner' }),
            }),
          }),
        }),
      );
    });

    it('does not fail an existing thread when the resolver throws', async () => {
      const resolveResourceId = vi.fn(async () => {
        throw new Error('SSO unavailable');
      });
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveResourceId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);

      // Pre-create the thread so the handler reuses it instead of creating one.
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      await memoryStore.saveThread({
        thread: {
          id: 'pre-existing',
          title: 'discord conversation',
          resourceId: 'original-owner',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {
            channel_platform: 'discord',
            channel_externalThreadId: 'channel-1:thread-1',
            channel_externalChannelId: 'channel-1',
          },
        },
      });

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });

      // A flaky resolver must not break message handling on an existing thread.
      await expect(
        (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext()),
      ).resolves.not.toThrow();
      expect(resolveResourceId).not.toHaveBeenCalled();
      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ resourceId: 'original-owner' }),
      );
    });

    it('does not create a thread when an approval action has no mapping', async () => {
      const adapter = createMockAdapter('discord');
      adapter.channelIdFromThreadId.mockImplementation((id: string) => id.split(':')[0]);
      const resolveResourceId = vi.fn(async () => 'sso-owner');
      const resolveThreadId = vi.fn(async () => 'resolved-thread');
      const channels = new AgentChannels({
        adapters: { discord: adapter },
        resolveResourceId,
        resolveThreadId,
      });
      channels.__setAgent(mockAgent);

      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      channels.__setLogger(logger as any);
      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);

      await (channels.sdk as any).processAction({
        actionId: 'tool_approve:tool-call-1',
        adapter,
        messageId: 'approval-card-1',
        threadId: 'channel-1:thread-1',
        user: { userId: 'clicker-1', userName: 'clicker', fullName: 'Clicker' },
        raw: {},
      });

      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const { threads } = await memoryStore.listThreads({
        filter: {
          metadata: {
            channel_platform: 'discord',
            channel_externalThreadId: 'channel-1:thread-1',
            channel_externalChannelId: 'channel-1',
          },
        },
        perPage: 10,
      });
      expect(threads).toHaveLength(0);
      expect(resolveResourceId).not.toHaveBeenCalled();
      expect(resolveThreadId).not.toHaveBeenCalled();
      expect(adapter.editMessage).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('No mapped channel thread found for tool approval action'),
        expect.anything(),
      );
    });
  });

  describe('per-agent thread identity', () => {
    function makeChatThread(overrides: Record<string, unknown> = {}) {
      return {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: undefined as any, // set per-test from the channels instance
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
        ...overrides,
      } as any;
    }

    const message = {
      id: 'message-1',
      text: 'hi',
      author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
      attachments: [],
    } as any;

    function makeMastra() {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      return {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;
    }

    const legacyFilter = {
      channel_platform: 'discord',
      channel_externalThreadId: 'channel-1:thread-1',
      channel_externalChannelId: 'channel-1',
    };

    it('stamps a newly created thread with the owning agent id', async () => {
      const mockMastra = makeMastra();
      await agentChannels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: agentChannels.adapters.discord });

      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const { threads } = await memoryStore.listThreads({
        filter: { metadata: legacyFilter },
        perPage: 10,
      });
      expect(threads).toHaveLength(1);
      expect(threads[0]!.metadata).toMatchObject({
        ...legacyFilter,
        channel_ownerId: 'test-agent',
      });
    });

    it('adopts an unclaimed legacy thread and stamps the agent id onto it', async () => {
      const mockMastra = makeMastra();
      await agentChannels.initialize(mockMastra);

      // Pre-upgrade thread: the three legacy metadata keys, no channel_ownerId.
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      await memoryStore.saveThread({
        thread: {
          id: 'legacy-thread',
          title: 'discord conversation',
          resourceId: 'original-owner',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { ...legacyFilter },
        },
      });

      const chatThread = makeChatThread({ adapter: agentChannels.adapters.discord });
      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      // The same thread is reused (no new thread) and now carries the agent id
      // while preserving its stored owner and existing metadata keys.
      const { threads } = await memoryStore.listThreads({
        filter: { metadata: legacyFilter },
        perPage: 10,
      });
      expect(threads).toHaveLength(1);
      expect(threads[0]!.id).toBe('legacy-thread');
      expect(threads[0]!.resourceId).toBe('original-owner');
      expect(threads[0]!.metadata).toMatchObject({
        ...legacyFilter,
        channel_ownerId: 'test-agent',
      });
    });

    it('never steals a thread claimed by a different agent', async () => {
      const mockMastra = makeMastra();
      await agentChannels.initialize(mockMastra);

      const memoryStore = await mockMastra.getStorage().getStore('memory');
      await memoryStore.saveThread({
        thread: {
          id: 'other-agents-thread',
          title: 'discord conversation',
          resourceId: 'other-owner',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { ...legacyFilter, channel_ownerId: 'other-agent' },
        },
      });

      const chatThread = makeChatThread({ adapter: agentChannels.adapters.discord });
      await (agentChannels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      const { threads } = await memoryStore.listThreads({
        filter: { metadata: legacyFilter },
        perPage: 10,
      });
      expect(threads).toHaveLength(2);

      // The other agent's thread is untouched.
      const otherThread = threads.find(t => t.id === 'other-agents-thread')!;
      expect(otherThread.resourceId).toBe('other-owner');
      expect(otherThread.metadata).toMatchObject({ ...legacyFilter, channel_ownerId: 'other-agent' });

      // A fresh thread was created for this agent, stamped with its own id.
      const ownThread = threads.find(t => t.id !== 'other-agents-thread')!;
      expect(ownThread.metadata).toMatchObject({ ...legacyFilter, channel_ownerId: 'test-agent' });
    });

    it('gives two agents their own threads for the same external conversation', async () => {
      const mockMastra = makeMastra();

      const agentA = createMockAgent('agent-a');
      const channelsA = new AgentChannels({ adapters: { discord: createMockAdapter('discord') } });
      channelsA.__setAgent(agentA);
      await channelsA.initialize(mockMastra);

      const agentB = createMockAgent('agent-b');
      const channelsB = new AgentChannels({ adapters: { discord: createMockAdapter('discord') } });
      channelsB.__setAgent(agentB);
      await channelsB.initialize(mockMastra);

      await (channelsA as any).processChatMessage(
        makeChatThread({ adapter: channelsA.adapters.discord }),
        message,
        mockMastra,
        new RequestContext(),
      );
      await (channelsB as any).processChatMessage(
        makeChatThread({ adapter: channelsB.adapters.discord }),
        message,
        mockMastra,
        new RequestContext(),
      );

      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const { threads } = await memoryStore.listThreads({
        filter: { metadata: legacyFilter },
        perPage: 10,
      });
      expect(threads).toHaveLength(2);
      const agentIds = threads.map(t => (t.metadata as any).channel_ownerId).sort();
      expect(agentIds).toEqual(['agent-a', 'agent-b']);
    });
  });

  describe('resolveThreadId', () => {
    function makeChatThread(overrides: Record<string, unknown> = {}) {
      return {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: false,
        adapter: undefined as any,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
        ...overrides,
      } as any;
    }

    const message = {
      id: 'message-1',
      text: 'hi',
      author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
      attachments: [],
    } as any;

    function makeMastra() {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      return {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;
    }

    it('marks only the run that creates the thread as a new channel thread', async () => {
      const channels = new AgentChannels({ adapters: { discord: createMockAdapter('discord') } });
      channels.__setAgent(mockAgent);
      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: channels.adapters.discord, isDM: true });

      const first = new RequestContext();
      await (channels as any).processChatMessage(chatThread, message, mockMastra, first);
      const second = new RequestContext();
      await (channels as any).processChatMessage(chatThread, { ...message, id: 'message-2' }, mockMastra, second);

      expect(first.get(NEW_CHANNEL_THREAD_KEY)).toBe(true);
      expect(second.get(NEW_CHANNEL_THREAD_KEY)).toBeUndefined();
    });

    it('creates the new thread with the resolver id, after the resourceId resolves', async () => {
      const resolveResourceId = vi.fn(async () => 'session-abc');
      const resolveThreadId = vi.fn(async ({ resourceId }: any) => resourceId);
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveResourceId,
        resolveThreadId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: channels.adapters.discord, isDM: true });

      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      // The hook saw the resolved owner and the built-in default.
      expect(resolveThreadId).toHaveBeenCalledWith(
        expect.objectContaining({
          platform: 'discord',
          thread: chatThread,
          message,
          resourceId: 'session-abc',
          defaultThreadId: expect.any(String),
        }),
      );
      // The stored thread carries the hook's id (= the session id here), so a
      // host addressing threads by session id resolves this thread directly.
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const stored = await memoryStore.getThreadById({ threadId: 'session-abc' });
      expect(stored).toMatchObject({ id: 'session-abc', resourceId: 'session-abc' });
      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          ifIdle: expect.objectContaining({
            streamOptions: expect.objectContaining({
              memory: expect.objectContaining({ thread: 'session-abc' }),
            }),
          }),
        }),
      );
    });

    it('passes the per-message requestContext to both resolvers', async () => {
      const resolveResourceId = vi.fn(async ({ requestContext }: any) => `tenant:${requestContext.get('tenantId')}`);
      const resolveThreadId = vi.fn(async ({ requestContext }: any) => `thread:${requestContext.get('tenantId')}`);
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveResourceId,
        resolveThreadId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      const requestContext = new RequestContext();
      requestContext.set('tenantId', 't-1');

      await (channels as any).processChatMessage(chatThread, message, mockMastra, requestContext);

      expect(resolveResourceId.mock.calls[0]![0].requestContext).toBe(requestContext);
      expect(resolveThreadId.mock.calls[0]![0].requestContext).toBe(requestContext);
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const stored = await memoryStore.getThreadById({ threadId: 'thread:t-1' });
      expect(stored).toMatchObject({ id: 'thread:t-1', resourceId: 'tenant:t-1' });
    });

    it('returning defaultThreadId keeps the built-in random id', async () => {
      const resolveThreadId = vi.fn(async ({ defaultThreadId }: any) => defaultThreadId);
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveThreadId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      const chatThread = makeChatThread({ adapter: channels.adapters.discord });

      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      const [{ defaultThreadId }] = resolveThreadId.mock.calls[0]!;
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const stored = await memoryStore.getThreadById({ threadId: defaultThreadId });
      expect(stored).toMatchObject({ id: defaultThreadId, resourceId: 'discord:user-1' });
    });

    it('falls back to the generated id when the resolver id already belongs to another thread', async () => {
      const resolveThreadId = vi.fn(async () => 'taken-id');
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveThreadId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);

      // An unrelated thread already owns the id the resolver returns.
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const original = {
        id: 'taken-id',
        title: 'someone elses thread',
        resourceId: 'other-owner',
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: { unrelated: true },
      };
      await memoryStore.saveThread({ thread: original });

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      // The original thread is untouched (saveThread upserts by id, so a
      // collision would have overwritten its owner and metadata).
      const kept = await memoryStore.getThreadById({ threadId: 'taken-id' });
      expect(kept).toMatchObject({ resourceId: 'other-owner', title: 'someone elses thread' });
      expect(kept?.metadata).toMatchObject({ unrelated: true });

      // The channel conversation got its own thread under a generated id.
      const { threads } = await memoryStore.listThreads({
        filter: { metadata: { channel_externalThreadId: 'channel-1:thread-1' } },
        perPage: 10,
      });
      expect(threads).toHaveLength(1);
      expect(threads[0]!.id).not.toBe('taken-id');
    });

    it('does not run the resolver when reusing an existing thread (keeps stored id)', async () => {
      const resolveThreadId = vi.fn(async () => 'should-not-be-used');
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        resolveThreadId,
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);

      const memoryStore = await mockMastra.getStorage().getStore('memory');
      await memoryStore.saveThread({
        thread: {
          id: 'pre-existing',
          title: 'discord conversation',
          resourceId: 'original-owner',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {
            channel_platform: 'discord',
            channel_externalThreadId: 'channel-1:thread-1',
            channel_externalChannelId: 'channel-1',
          },
        },
      });

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await (channels as any).processChatMessage(chatThread, message, mockMastra, new RequestContext());

      expect(resolveThreadId).not.toHaveBeenCalled();
      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          ifIdle: expect.objectContaining({
            streamOptions: expect.objectContaining({
              memory: expect.objectContaining({ thread: 'pre-existing' }),
            }),
          }),
        }),
      );
    });
  });

  describe('handler context', () => {
    const message = {
      id: 'message-1',
      text: 'hi',
      author: { userId: 'user-1', userName: 'tyler', fullName: 'Tyler Barnes' },
      attachments: [],
    } as any;

    function makeMastra() {
      const db = new InMemoryDB();
      const memoryStore = new InMemoryMemory({ db });
      return {
        getStorage: () => ({ getStore: () => memoryStore }),
        getServer: () => null,
        getLogger: () => noopLogger,
      } as any;
    }

    function makeChatThread(overrides: Record<string, unknown> = {}) {
      return {
        id: 'channel-1:thread-1',
        channelId: 'channel-1',
        isDM: true,
        isSubscribed: vi.fn().mockResolvedValue(true),
        subscribe: vi.fn().mockResolvedValue(undefined),
        mentionUser: vi.fn((userId: string) => `<@${userId}>`),
        messages: (async function* () {})(),
        ...overrides,
      } as any;
    }

    describe('handler error diagnostics', () => {
      afterEach(() => vi.restoreAllMocks());

      function embeddedRecord(line: string) {
        const json = line.slice(line.indexOf('Error handling message ') + 'Error handling message '.length);
        for (let end = 1; end <= json.length; end++) {
          if (json[end - 1] !== '}') continue;
          try {
            return JSON.parse(json.slice(0, end));
          } catch {
            // Nested objects and trailing console metadata are not the complete record.
          }
        }
        throw new Error('No complete JSON diagnostic on the first physical line');
      }

      async function fixture(
        thrown: unknown,
        options: {
          platform?: string;
          threadId?: string;
          formatError?: ChannelAdapterBaseConfig['formatError'];
          logger?: IMastraLogger;
        } = {},
      ) {
        const chatMod = await getChatModule();
        let handler: (...args: any[]) => Promise<void> = async () => {
          throw new Error('Handler not registered');
        };
        vi.spyOn(chatMod.Chat.prototype, 'onDirectMessage').mockImplementation(fn => {
          handler = fn as typeof handler;
          return chatMod.Chat.prototype;
        });
        const platform = options.platform ?? 'slack';
        const channels = new AgentChannels({
          adapters: { [platform]: { adapter: createMockAdapter(platform), formatError: options.formatError } },
        });
        channels.__setAgent(mockAgent);
        const mastra = makeMastra();
        await channels.initialize(mastra);
        const storage = vi.spyOn(mastra, 'getStorage').mockImplementation(() => {
          throw thrown;
        });
        const output = vi.spyOn(console, 'error').mockImplementation(() => {});
        channels.__setLogger(options.logger ?? new ConsoleLogger());
        const thread = makeChatThread({
          id: options.threadId ?? 'slack:C123:1790610846.868069',
          adapter: channels.adapters[platform],
          post: vi.fn().mockResolvedValue(undefined),
        });
        const incoming = { ...message, id: '1790610846.868069', author: { userId: 'U123' } };
        return {
          thread,
          incoming,
          storage,
          output,
          run: (skipped: any[] = []) => handler(thread, incoming, {}, { skipped }),
          record: () => {
            expect(output).toHaveBeenCalledTimes(1);
            const rendered = format(...output.mock.calls[0]!);
            expect(rendered).toMatch(/^\[CHANNEL\] \[/);
            const record = embeddedRecord(rendered.split('\n')[0]!);
            expect(JSON.parse(JSON.stringify(output.mock.calls[0]![1]))).toEqual(record);
            return record;
          },
        };
      }

      it('puts selected pre-session error messages and exact correlation on the first console line', async () => {
        const cause = new Error('SYNTHETIC_DATABASE_CAUSE');
        const error = new Error('SYNTHETIC_PRE_SESSION_FAILURE', { cause });
        const f = await fixture(error);
        await f.run();
        expect(f.storage).toHaveBeenCalled();
        expect(mockAgent.sendMessage).not.toHaveBeenCalled();
        expect(f.record()).toEqual({
          platform: 'slack',
          threadId: 'slack:C123:1790610846.868069',
          messageId: '1790610846.868069',
          authorId: 'U123',
          error: {
            message: error.message,
            cause: { message: cause.message },
          },
        });
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('❌ Error: SYNTHETIC_PRE_SESSION_FAILURE');
      });

      it('logs a string throw as a message', async () => {
        const f = await fixture('plain string');
        await f.run();
        expect(f.record().error).toEqual({ message: 'plain string' });
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('❌ Error: plain string');
      });

      it("passes the original Error and the run's request context to the custom formatter", async () => {
        const error = new Error('failure');
        const formatError = vi.fn(() => 'custom feedback');
        const f = await fixture(error, { formatError });
        await f.run();
        expect(f.record().error.message).toBe('failure');
        expect(formatError).toHaveBeenCalledExactlyOnceWith(error, { requestContext: expect.any(RequestContext) });
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('custom feedback');
      });

      it.each(['toJSON', 'frozen', 'circular', 'bigint', 'cause', 'toString'])(
        'extracts selected fields and continues to later senders for %s',
        async kind => {
          const error = new Error('failure');
          if (kind === 'toJSON') {
            Object.assign(error, {
              toJSON: () => {
                throw new Error('serializer failed');
              },
            });
          } else if (kind === 'frozen') {
            Object.freeze(error);
          } else if (kind === 'circular') {
            Object.assign(error, { self: error });
          } else if (kind === 'bigint') {
            Object.assign(error, { value: 1n });
          } else if (kind === 'toString') {
            Object.assign(error, {
              value: 1n,
              toString: () => {
                throw new Error('coercion failed');
              },
            });
          } else {
            error.cause = error;
          }
          const f = await fixture(error);
          f.storage.mockImplementationOnce(() => {
            throw error;
          });
          f.storage.mockImplementationOnce(() => {
            throw new Error('later failure');
          });
          await expect(f.run([{ ...f.incoming, id: 'earlier', author: { userId: 'OTHER' } }])).resolves.toBeUndefined();
          expect(f.thread.post).toHaveBeenNthCalledWith(1, '❌ Error: failure');
          expect(f.thread.post).toHaveBeenNthCalledWith(2, '❌ Error: later failure');
          expect(f.output).toHaveBeenCalledTimes(2);
          const records = f.output.mock.calls.map(call => embeddedRecord(format(...call).split('\n')[0]!));
          expect(records[0].error).toEqual({
            message: 'failure',
            ...(kind === 'cause' ? { cause: { message: 'failure' } } : {}),
          });
          expect(records[1].error.message).toBe('later failure');
          expect(records.map(record => record.authorId)).toEqual(['OTHER', 'U123']);
        },
      );

      it('omits payloads, stacks and deeper causes without invoking custom serializers', async () => {
        const toJSON = vi.fn(() => ({ message: 'SENTINEL_SERIALIZER' }));
        const stack = vi.fn(() => 'SENTINEL_STACK');
        const cause = Object.assign(new Error('database unavailable'), {
          cause: new Error('SENTINEL_DEEP_CAUSE'),
          request: { headers: { authorization: 'SENTINEL_TOKEN' } },
          toJSON,
        });
        const error = Object.assign(new Error('session failed', { cause }), {
          details: { errorMessage: 'SENTINEL_UNUSED_FALLBACK', body: 'SENTINEL_BODY' },
          response: { body: 'SENTINEL_RESPONSE' },
          toJSON,
        });
        Object.defineProperty(error, 'stack', { get: stack });
        Object.defineProperty(cause, 'stack', { get: stack });
        const f = await fixture(error);
        await f.run();
        expect(f.record().error).toEqual({
          message: 'session failed',
          cause: { message: 'database unavailable' },
        });
        expect(toJSON).not.toHaveBeenCalled();
        expect(stack).not.toHaveBeenCalled();
        expect(format(...f.output.mock.calls[0]!)).not.toContain('SENTINEL');
        expect(JSON.stringify(f.output.mock.calls[0]![1])).not.toContain('SENTINEL');
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('❌ Error: session failed');
      });

      it('includes Mastra classification without details or custom toJSON output', async () => {
        const error = new MastraError(
          {
            id: 'CHANNEL_STORAGE_FAILED',
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.SYSTEM,
            text: 'session failed',
            details: { errorMessage: 'SENTINEL_UNUSED_FALLBACK', token: 'SENTINEL_TOKEN' },
          },
          new Error('database unavailable'),
        );
        const toJSON = vi.spyOn(error, 'toJSON');
        const formatError = vi.fn(() => 'custom feedback');
        const f = await fixture(error, { formatError });
        await f.run();
        expect(f.record().error).toEqual({
          message: 'session failed',
          code: 'CHANNEL_STORAGE_FAILED',
          domain: 'STORAGE',
          category: 'SYSTEM',
          cause: { message: 'database unavailable' },
        });
        expect(toJSON).not.toHaveBeenCalled();
        expect(format(...f.output.mock.calls[0]!)).not.toContain('SENTINEL');
        expect(formatError).toHaveBeenCalledExactlyOnceWith(error, { requestContext: expect.any(RequestContext) });
      });

      it('does not serialize non-string Mastra classification fields', async () => {
        const toJSON = vi.fn(() => 'SENTINEL_CLASSIFICATION');
        const error = Object.assign(
          new MastraError({
            id: 'INVALID_CLASSIFICATION',
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.SYSTEM,
            text: 'failure',
          }),
          { id: { toJSON }, domain: { toJSON }, category: { toJSON } },
        );
        const f = await fixture(error);
        await f.run();
        expect(f.record().error).toEqual({ message: 'failure' });
        expect(toJSON).not.toHaveBeenCalled();
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('❌ Error: failure');
      });

      it('reads each Mastra classification field once before selecting its string value', async () => {
        const toJSON = vi.fn(() => ({ privateData: 'SENTINEL_CLASSIFICATION' }));
        const id = vi.fn().mockReturnValueOnce('CHANNEL_STORAGE_FAILED').mockReturnValue({ toJSON });
        const domain = vi.fn().mockReturnValueOnce('STORAGE').mockReturnValue({ toJSON });
        const category = vi.fn().mockReturnValueOnce('SYSTEM').mockReturnValue({ toJSON });
        const error = new MastraError({
          id: 'CHANNEL_STORAGE_FAILED',
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.SYSTEM,
          text: 'failure',
        });
        Object.defineProperties(error, { id: { get: id }, domain: { get: domain }, category: { get: category } });
        const f = await fixture(error);
        await f.run();
        expect(f.record().error).toEqual({
          message: 'failure',
          code: 'CHANNEL_STORAGE_FAILED',
          domain: 'STORAGE',
          category: 'SYSTEM',
        });
        expect(id).toHaveBeenCalledTimes(1);
        expect(domain).toHaveBeenCalledTimes(1);
        expect(category).toHaveBeenCalledTimes(1);
        expect(toJSON).not.toHaveBeenCalled();
        expect(format(...f.output.mock.calls[0]!)).not.toContain('SENTINEL');
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('❌ Error: failure');
      });

      it.each([
        { details: { errorMessage: 'fallback message', token: 'SENTINEL_TOKEN' } },
        { message: '', details: { errorMessage: 'fallback message', token: 'SENTINEL_TOKEN' } },
        new MastraError({
          id: 'EMPTY_MESSAGE',
          domain: ErrorDomain.AGENT,
          category: ErrorCategory.SYSTEM,
          text: '',
          details: { errorMessage: 'fallback message', token: 'SENTINEL_TOKEN' },
        }),
      ])('uses only details.errorMessage when no useful message is available (%#)', async error => {
        const f = await fixture(error, { formatError: () => 'feedback' });
        await f.run();
        expect(f.record().error.message).toBe('fallback message');
        expect(f.record().error).not.toHaveProperty('details');
        expect(format(...f.output.mock.calls[0]!)).not.toContain('SENTINEL');
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('feedback');
      });

      it.each(['cause message', { details: { errorMessage: 'cause message', token: 'SENTINEL_TOKEN' } }])(
        'extracts only the immediate cause message (%#)',
        async cause => {
          const f = await fixture(new Error('failure', { cause }));
          await f.run();
          expect(f.record().error).toEqual({ message: 'failure', cause: { message: 'cause message' } });
        },
      );

      it.each(['', { details: { errorMessage: '' } }])('omits an empty immediate cause message (%#)', async cause => {
        const f = await fixture(new Error('failure', { cause }));
        await f.run();
        expect(f.record().error).toEqual({ message: 'failure' });
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('❌ Error: failure');
      });

      it.each([null, undefined, '', { details: { errorMessage: '' } }, { details: { token: 'SENTINEL_TOKEN' } }])(
        'uses a static message for a throw without a useful message (%#)',
        async error => {
          const f = await fixture(error, { formatError: () => 'feedback' });
          await f.run();
          expect(f.record().error).toEqual({ message: 'Unknown error' });
          expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('feedback');
        },
      );

      it('keeps feedback working if reading the selected cause fails', async () => {
        const error = new Error('failure');
        Object.defineProperty(error, 'cause', {
          get: () => {
            throw new Error('SENTINEL_GETTER');
          },
        });
        const f = await fixture(error);
        await f.run();
        expect(f.record().error).toEqual({ message: 'Error details unavailable' });
        expect(f.thread.post).toHaveBeenCalledExactlyOnceWith('❌ Error: failure');
      });

      it('retains ConsoleLogger filter and observability export envelopes', async () => {
        const filter = vi.fn<LogFilter>(() => true);
        const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const logger = new ConsoleLogger({ filter });
        logger.__attachObservability({
          resolveTraceFields: () => undefined,
          getLogSink: () => sink,
          options: { correlation: true, export: true },
        });
        const error = Object.assign(new Error('failure'), { request: { authorization: 'SENTINEL_TOKEN' } });
        const f = await fixture(error, { logger });
        await f.run();
        const record = f.record();
        expect(filter).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            component: 'CHANNEL',
            level: 'error',
            args: [record],
          }),
        );
        expect(embeddedRecord(filter.mock.calls[0]![0].message)).toEqual(record);
        expect(sink.error).toHaveBeenCalledExactlyOnceWith(expect.any(String), record);
        expect(JSON.parse(JSON.stringify(sink.error.mock.calls[0]![1]))).toEqual(record);
        expect(embeddedRecord(sink.error.mock.calls[0]![0])).toEqual(record);
        expect(JSON.parse(JSON.stringify(filter.mock.calls[0]![0].args))).toEqual([record]);
        expect(JSON.stringify(sink.error.mock.calls)).not.toContain('SENTINEL');
        expect(JSON.stringify(filter.mock.calls)).not.toContain('SENTINEL');
      });

      it('retains structured metadata in a custom IMastraLogger', async () => {
        const capture = vi.fn();
        const logger: IMastraLogger = {
          debug: vi.fn(),
          info: vi.fn(),
          warn: vi.fn(),
          error: capture,
          trackException: vi.fn(),
          getTransports: () => new Map(),
          listLogs: async () => ({ logs: [], total: 0, page: 1, perPage: 100, hasMore: false }),
          listLogsByRunId: async () => ({ logs: [], total: 0, page: 1, perPage: 100, hasMore: false }),
        };
        const error = new Error('failure');
        const f = await fixture(error, { logger });
        await f.run();
        expect(capture).toHaveBeenCalledTimes(1);
        const [text, metadata] = capture.mock.calls[0]!;
        const record = embeddedRecord(text);
        expect(JSON.parse(JSON.stringify(metadata))).toEqual(record);
        expect(record).toMatchObject({
          platform: 'slack',
          threadId: f.thread.id,
          messageId: f.incoming.id,
          authorId: 'U123',
        });
        expect(metadata.error).toEqual(record.error);
      });

      it('keeps deliberate refusal silent and produces no ordinary error diagnostic', async () => {
        const f = await fixture(new ChannelSessionRejectedError('refused'));
        await f.run();
        expect(f.output).not.toHaveBeenCalled();
        expect(f.thread.post).not.toHaveBeenCalled();
      });

      it.each(['formatter', 'post'])('preserves existing %s failure behavior', async mode => {
        const formatError = vi.fn(() => {
          if (mode === 'formatter') throw new Error('formatter failed');
          return 'feedback';
        });
        const f = await fixture(new Error('failure'), { formatError });
        if (mode === 'post') f.thread.post.mockRejectedValue(new Error('post failed'));
        await expect(f.run()).resolves.toBeUndefined();
        expect(f.record().error.message).toBe('failure');
        expect(f.thread.post).toHaveBeenCalledTimes(mode === 'post' ? 1 : 0);
      });

      it('continues to the next sender after an ordinary failed run', async () => {
        const f = await fixture(new Error('failure'));
        await f.run([{ ...f.incoming, id: 'earlier', author: { userId: 'OTHER' } }]);
        expect(f.storage).toHaveBeenCalledTimes(2);
        expect(f.thread.post).toHaveBeenCalledTimes(2);
        expect(f.output).toHaveBeenCalledTimes(2);
        expect(f.output.mock.calls.map(call => embeddedRecord(format(...call).split('\n')[0]!).authorId)).toEqual([
          'OTHER',
          'U123',
        ]);
      });
    });

    it('passes the resolved Mastra instance to a custom handler as ctx.mastra', async () => {
      const chatMod = await getChatModule();
      // Capture the wrapper AgentChannels registers with the Chat SDK so we can
      // drive it directly and inspect what it forwards to our custom handler.
      let registeredDMWrapper: ((thread: any, message: any) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const onDirectMessage = vi.fn(async () => {});
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
      });
      channels.__setAgent(mockAgent);

      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);

      expect(registeredDMWrapper).toBeTypeOf('function');

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, message);

      expect(onDirectMessage).toHaveBeenCalledTimes(1);
      // 4th arg is the per-message handler context carrying the resolved
      // Mastra instance plus run-level and Signal-level context.
      const ctx = onDirectMessage.mock.calls[0]![3];
      expect(ctx).toEqual({
        mastra: mockMastra,
        requestContext: expect.any(RequestContext),
        signalMetadata: {},
        skipped: [],
      });

      spy.mockRestore();
    });

    it('gives a custom handler the messages batched by the SDK as ctx.skipped', async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((...args: any[]) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const onDirectMessage = vi.fn(async () => {});
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const earlier = { ...message, id: 'msg-earlier', text: 'first part' };
      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, message, {}, { skipped: [earlier], totalSinceLastHandler: 2 });

      const ctx = onDirectMessage.mock.calls[0]![3] as { skipped: unknown[] };
      expect(ctx.skipped).toEqual([earlier]);

      spy.mockRestore();
    });

    it.each([
      [{ ms: 60_000 }, ['hold', 'dispatch']],
      [undefined, ['dispatch']],
    ])('applies approvalHold %j before dispatching the message', async (approvalHold, expected) => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((...args: any[]) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });
      const channels = new AgentChannels({
        adapters: { discord: { adapter: createMockAdapter('discord'), approvalHold } },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());
      const order: string[] = [];
      vi.spyOn(channels as any, 'answerHeldApproval').mockImplementation(async (args: any) => {
        order.push('hold');
        expect(args).toMatchObject({ holdMs: 60_000, sender: message.author.userId });
      });
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockImplementation(async () => {
        order.push('dispatch');
      });

      await registeredDMWrapper!(makeChatThread({ adapter: channels.adapters.discord }), message, {});

      expect(order).toEqual(expected);
      spy.mockRestore();
    });

    it('merges batched messages into one agent turn, oldest first', async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((...args: any[]) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const dispatches: any[] = [];
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockImplementation(async (args: any) => {
        dispatches.push(args);
      });

      const first = { ...message, id: 'm1', text: 'first part', formatted: undefined, attachments: [] };
      const second = { ...message, id: 'm2', text: 'second part', formatted: undefined, attachments: [] };
      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, second, {}, { skipped: [first], totalSinceLastHandler: 2 });

      expect(dispatches).toHaveLength(1);
      const serialized = JSON.stringify(dispatches[0].signalContents);
      expect(serialized).toContain('first part');
      expect(serialized).toContain('second part');
      expect(serialized.indexOf('first part')).toBeLessThan(serialized.indexOf('second part'));

      spy.mockRestore();
    });

    it('does not repeat batched messages as thread history on a first mention', async () => {
      const chatMod = await getChatModule();
      let registeredMentionWrapper: ((...args: any[]) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onNewMention').mockImplementation((handler: any) => {
        registeredMentionWrapper = handler;
      });

      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const dispatches: any[] = [];
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockImplementation(async (args: any) => {
        dispatches.push(args);
      });
      let historySignals: any[] = [];
      vi.spyOn(channels as any, 'persistThreadHistorySignals').mockImplementation(async (args: any) => {
        historySignals = await args.buildSignals();
        return true;
      });

      const first = { ...message, id: 'm1', text: 'first part', formatted: undefined, attachments: [] };
      const second = { ...message, id: 'm2', text: 'second part', formatted: undefined, attachments: [] };
      const older = { ...message, id: 'm0', text: 'older chatter', formatted: undefined, attachments: [] };
      const chatThread = makeChatThread({
        adapter: channels.adapters.discord,
        isDM: false,
        isSubscribed: vi.fn().mockResolvedValue(false),
        // newest-first, as the SDK yields them
        messages: (async function* () {
          yield second;
          yield first;
          yield older;
        })(),
      });
      await registeredMentionWrapper!(chatThread, second, { skipped: [first], totalSinceLastHandler: 2 });

      // The batched messages are the trigger, not history; only the older
      // message is persisted as a history row.
      expect(historySignals.map(s => s.contents)).toEqual(['older chatter']);
      const serialized = JSON.stringify(dispatches[0].signalContents);
      expect(serialized).not.toContain('older chatter');
      expect(serialized).not.toContain('[Thread context');
      expect(serialized.split('first part')).toHaveLength(2);

      spy.mockRestore();
    });

    it("dispatches another sender's batched messages as their own turn", async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((...args: any[]) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const dispatches: any[] = [];
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockImplementation(async (args: any) => {
        dispatches.push(args);
      });

      const fromOther = {
        ...message,
        id: 'm1',
        text: 'other user text',
        author: { userId: 'user-2', userName: 'mallory' },
        attachments: [],
      };
      const current = { ...message, id: 'm2', text: 'my text', formatted: undefined, attachments: [] };
      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, current, {}, { skipped: [fromOther], totalSinceLastHandler: 2 });

      expect(dispatches).toHaveLength(2);
      const firstTurn = JSON.stringify(dispatches[0].signalContents);
      const secondTurn = JSON.stringify(dispatches[1].signalContents);
      expect(firstTurn).toContain('other user text');
      expect(firstTurn).not.toContain('my text');
      expect(secondTurn).toContain('my text');
      expect(secondTurn).not.toContain('other user text');
      expect(dispatches[0].attributes.messageId).toBe('m1');
      expect(dispatches[1].attributes.messageId).toBe('m2');

      spy.mockRestore();
    });

    it("isolates each sender's run and keeps going when one run is refused", async () => {
      const chatMod = await getChatModule();
      const { ChannelSessionRejectedError } = await import('../errors');
      let registeredDMWrapper: ((...args: any[]) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const contexts: any[] = [];
      const onDirectMessage = vi.fn((thread: any, msg: any, defaultHandler: any, ctx: any) => {
        contexts.push(ctx);
        ctx.requestContext.set('tenant', msg.author.userId ?? 'anon');
        return defaultHandler(thread, msg);
      });
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const calls: { id: string; tenant: unknown }[] = [];
      vi.spyOn(channels as any, 'processChatMessage').mockImplementation(async (...args: any[]) => {
        calls.push({ id: args[1].id, tenant: args[3].get('tenant') });
        if (args[1].id === 'a') throw new ChannelSessionRejectedError('no');
      });

      const author = (userId?: string) => ({ userId, userName: userId ?? 'anon' });
      const skipped = [
        { ...message, id: 'a', author: author('user-a') },
        { ...message, id: 'anon1', author: author(undefined) },
        { ...message, id: 'anon2', author: author(undefined) },
      ];
      const current = { ...message, id: 'c', author: author('user-c') };
      await registeredDMWrapper!(
        makeChatThread({ adapter: channels.adapters.discord }),
        current,
        {},
        {
          skipped,
          totalSinceLastHandler: 4,
        },
      );

      // One handler call per sender run, each with its own fresh context.
      expect(onDirectMessage.mock.calls.map(c => c[1].id)).toEqual(['a', 'anon1', 'anon2', 'c']);
      expect(new Set(contexts.map(c => c.requestContext)).size).toBe(4);
      for (const ctx of contexts) expect(ctx.skipped).toEqual([]);
      expect(calls).toEqual([
        { id: 'a', tenant: 'user-a' },
        { id: 'anon1', tenant: 'anon' },
        { id: 'anon2', tenant: 'anon' },
        { id: 'c', tenant: 'user-c' },
      ]);

      spy.mockRestore();
    });

    function registerDM(
      handlers: Record<string, unknown>,
      method: 'onDirectMessage' | 'onNewMention' = 'onDirectMessage',
    ) {
      return (async () => {
        const chatMod = await getChatModule();
        let wrapper: ((...args: any[]) => Promise<unknown>) | undefined;
        const spy = vi.spyOn(chatMod.Chat.prototype as any, method).mockImplementation((handler: any) => {
          wrapper = handler;
        });
        const channels = new AgentChannels({ adapters: { discord: createMockAdapter('discord') }, handlers });
        channels.__setAgent(mockAgent);
        await channels.initialize(makeMastra());
        const processed: any[][] = [];
        vi.spyOn(channels as any, 'processChatMessage').mockImplementation(async (...args: any[]) => {
          processed.push(args);
        });
        const thread = makeChatThread({ adapter: channels.adapters.discord });
        const batch = (current: any, skipped: any[]) =>
          method === 'onDirectMessage'
            ? wrapper!(thread, current, {}, { skipped, totalSinceLastHandler: skipped.length + 1 })
            : wrapper!(thread, current, { skipped, totalSinceLastHandler: skipped.length + 1 });
        return { channels, processed, batch, restore: () => spy.mockRestore() };
      })();
    }
    const from = (id: string, userId: string | undefined, extra: Record<string, unknown> = {}) => ({
      ...message,
      id,
      author: { userId, userName: userId ?? 'anon' },
      ...extra,
    });

    it('gives each sender run its own skipped messages and run-bound defaultHandler', async () => {
      const onDirectMessage = vi.fn((thread: any, msg: any, defaultHandler: any) => defaultHandler(thread, msg));
      const h = await registerDM({ onDirectMessage });
      const [A1, B1, B2, A2] = [from('A1', 'user-a'), from('B1', 'user-b'), from('B2', 'user-b'), from('A2', 'user-a')];
      await h.batch(A2, [A1, B1, B2]);

      expect(onDirectMessage.mock.calls.map(c => [c[1].id, c[3].skipped.map((m: any) => m.id)])).toEqual([
        ['A1', []],
        ['B2', ['B1']],
        ['A2', []],
      ]);
      // processChatMessage(thread, message, mastra, requestContext, signalMetadata, skipped, batchIds)
      expect(h.processed.map(a => [a[1].id, a[5].map((m: any) => m.id), [...a[6]]])).toEqual([
        ['A1', [], ['A1', 'B1', 'B2', 'A2']],
        ['B2', ['B1'], ['A1', 'B1', 'B2', 'A2']],
        ['A2', [], ['A1', 'B1', 'B2', 'A2']],
      ]);
      h.restore();
    });

    it('logs a throwing handler, keeps going with later senders, and re-throws the first error', async () => {
      const onDirectMessage = vi.fn(async (thread: any, msg: any, defaultHandler: any) => {
        if (msg.id === 'A1') throw new Error('host boom');
        await defaultHandler(thread, msg);
      });
      const h = await registerDM({ onDirectMessage });
      const log = vi.spyOn(h.channels as any, 'log');
      await expect(h.batch(from('B1', 'user-b'), [from('A1', 'user-a')])).rejects.toThrow('host boom');

      expect(onDirectMessage).toHaveBeenCalledTimes(2);
      expect(h.processed.map(a => a[1].id)).toEqual(['B1']);
      expect(log).toHaveBeenCalledExactlyOnceWith(
        'error',
        'Custom channel handler failed; continuing with later senders',
        {
          platform: 'discord',
          threadId: 'channel-1:thread-1',
          messageId: 'A1',
          authorId: 'user-a',
          error: expect.objectContaining({ message: 'host boom' }),
        },
      );
      h.restore();
    });

    it('logs every later handler error since only the first is re-thrown', async () => {
      const onDirectMessage = vi.fn(async (_thread: any, msg: any) => {
        throw new Error(msg.id === 'A1' ? 'boom1' : 'boom2');
      });
      const h = await registerDM({ onDirectMessage });
      const log = vi.spyOn(h.channels as any, 'log');
      await expect(h.batch(from('B1', 'user-b'), [from('A1', 'user-a')])).rejects.toThrow('boom1');

      expect(log.mock.calls.map(c => [c[1], (c[2] as any).error.message])).toEqual([
        ['Custom channel handler failed; continuing with later senders', 'boom1'],
        ['Custom channel handler failed for another sender in the batch', 'boom2'],
      ]);
      h.restore();
    });

    it('still rejects when a handler throws undefined', async () => {
      const onDirectMessage = vi.fn(async () => {
        throw undefined;
      });
      const h = await registerDM({ onDirectMessage });
      await expect(h.batch(from('B1', 'user-b'), [from('A1', 'user-a')])).rejects.toBeUndefined();
      expect(onDirectMessage).toHaveBeenCalledTimes(2);
      h.restore();
    });

    it('propagates an unbatched handler throw without logging', async () => {
      const onDirectMessage = vi.fn(async () => {
        throw new Error('solo boom');
      });
      const h = await registerDM({ onDirectMessage });
      const log = vi.spyOn(h.channels as any, 'log');
      await expect(h.batch(from('A1', 'user-a'), [])).rejects.toThrow('solo boom');
      expect(onDirectMessage).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
      h.restore();
    });

    it('dispatches an unbatched message through the handler exactly once', async () => {
      const onDirectMessage = vi.fn((thread: any, msg: any, defaultHandler: any) => defaultHandler(thread, msg));
      const h = await registerDM({ onDirectMessage });
      await h.batch(from('A1', 'user-a'), []);
      expect(onDirectMessage).toHaveBeenCalledTimes(1);
      expect(h.processed).toHaveLength(1);
      expect(onDirectMessage.mock.calls[0]![3].skipped).toEqual([]);
      h.restore();
    });

    it('never groups messages without a userId', async () => {
      const onDirectMessage = vi.fn((thread: any, msg: any, defaultHandler: any) => defaultHandler(thread, msg));
      const h = await registerDM({ onDirectMessage });
      await h.batch(from('anon3', undefined), [from('anon1', undefined), from('anon2', undefined)]);
      expect(onDirectMessage.mock.calls.map(c => [c[1].id, c[3].skipped])).toEqual([
        ['anon1', []],
        ['anon2', []],
        ['anon3', []],
      ]);
      h.restore();
    });

    it('gives each run fresh signal metadata and continues past a run that skips defaultHandler', async () => {
      const seen: unknown[] = [];
      const onDirectMessage = vi.fn(async (thread: any, msg: any, defaultHandler: any, ctx: any) => {
        seen.push(ctx.signalMetadata.x);
        ctx.signalMetadata.x = msg.id;
        if (msg.id === 'B1') return; // host refuses the middle sender
        await defaultHandler(thread, msg);
      });
      const h = await registerDM({ onDirectMessage });
      await h.batch(from('C1', 'user-c'), [from('A1', 'user-a'), from('B1', 'user-b')]);
      expect(seen).toEqual([undefined, undefined, undefined]);
      expect(h.processed.map(a => [a[1].id, a[4]])).toEqual([
        ['A1', { x: 'A1' }],
        ['C1', { x: 'C1' }],
      ]);
      h.restore();
    });

    it('runs the custom onMention handler once per sender in a mention batch', async () => {
      const onMention = vi.fn((thread: any, msg: any, defaultHandler: any) => defaultHandler(thread, msg));
      const h = await registerDM({ onMention }, 'onNewMention');
      await h.batch(from('A1', 'user-a', { isMention: true }), [from('B1', 'user-b', { isMention: false })]);
      expect(onMention.mock.calls.map(c => [c[1].id, c[1].isMention])).toEqual([
        ['B1', false],
        ['A1', true],
      ]);
      expect(h.processed.map(a => a[1].id)).toEqual(['B1', 'A1']);
      h.restore();
    });

    it('gives a custom handler the request context for the run', async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((thread: any, message: any) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const onDirectMessage = vi.fn(async () => {});
      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, message);

      const ctx = onDirectMessage.mock.calls[0]![3] as { requestContext: RequestContext };
      expect(ctx.requestContext).toBeInstanceOf(RequestContext);

      spy.mockRestore();
    });

    it('carries a handler write on the request context through to dispatch', async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((thread: any, message: any) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      // A custom handler stamps the tenant, then defers to the default handler —
      // this is the seam the Slack host uses to run under the linked user.
      const onDirectMessage = vi.fn(async (thread: any, msg: any, defaultHandler: any, ctx: any) => {
        ctx.requestContext.set('user', { id: 'user-from-handler' });
        await defaultHandler(thread, msg);
      });

      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      // Intercept the dispatch to read the request context the run receives.
      let dispatched: RequestContext | undefined;
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockImplementation(async (args: any) => {
        dispatched = args.requestContext;
      });

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, message);

      expect(dispatched).toBeDefined();
      // The handler's write survived, and core's own enrichment sits alongside it.
      expect(dispatched!.get('user')).toEqual({ id: 'user-from-handler' });
      expect(dispatched!.get('channel')).toBeDefined();

      spy.mockRestore();
    });

    it('lets resolvers read a value the handler wrote on the request context', async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((thread: any, message: any) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const onDirectMessage = vi.fn(async (thread: any, msg: any, defaultHandler: any, ctx: any) => {
        ctx.requestContext.set('user', { id: 'user-from-handler' });
        await defaultHandler(thread, msg);
      });
      const resolveResourceId = vi.fn(async ({ requestContext }: any) => `resource:${requestContext.get('user').id}`);
      const resolveThreadId = vi.fn(async ({ requestContext }: any) => `thread:${requestContext.get('user').id}`);

      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
        resolveResourceId,
        resolveThreadId,
      });
      channels.__setAgent(mockAgent);
      const mockMastra = makeMastra();
      await channels.initialize(mockMastra);
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockImplementation(async () => {});

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, message);

      const handlerRequestContext = onDirectMessage.mock.calls[0]![3].requestContext;
      expect(resolveResourceId.mock.calls[0]![0].requestContext).toBe(handlerRequestContext);
      expect(resolveThreadId.mock.calls[0]![0].requestContext).toBe(handlerRequestContext);
      const memoryStore = await mockMastra.getStorage().getStore('memory');
      const stored = await memoryStore.getThreadById({ threadId: 'thread:user-from-handler' });
      expect(stored).toMatchObject({ id: 'thread:user-from-handler', resourceId: 'resource:user-from-handler' });

      spy.mockRestore();
    });

    it('forwards handler signal metadata to sendMessage', async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((thread: any, message: any) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const onDirectMessage = vi.fn(async (thread: any, msg: any, defaultHandler: any, ctx: any) => {
        ctx.signalMetadata.attachments = [{ id: 'file-1', mediaType: 'application/pdf' }];
        await defaultHandler(thread, msg);
      });

      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      await registeredDMWrapper!(chatThread, message);

      expect(mockAgent.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: {
            attachments: [{ id: 'file-1', mediaType: 'application/pdf' }],
          },
        }),
        expect.anything(),
      );

      spy.mockRestore();
    });

    it('does not leak one message handler context into the next', async () => {
      const chatMod = await getChatModule();
      let registeredDMWrapper: ((thread: any, message: any) => unknown) | undefined;
      const spy = vi.spyOn(chatMod.Chat.prototype as any, 'onDirectMessage').mockImplementation((handler: any) => {
        registeredDMWrapper = handler;
      });

      const seen: (unknown | undefined)[] = [];
      const seenSignalMetadata: (unknown | undefined)[] = [];
      const onDirectMessage = vi.fn(async (_thread: any, _msg: any, _defaultHandler: any, ctx: any) => {
        // Record what this message's context already carried on arrival, then
        // write a marker that must not survive into the next message.
        seen.push(ctx.requestContext.get('leak-marker'));
        ctx.requestContext.set('leak-marker', 'from-first-message');
        seenSignalMetadata.push(ctx.signalMetadata['leak-marker']);
        ctx.signalMetadata['leak-marker'] = 'from-first-message';
      });

      const channels = new AgentChannels({
        adapters: { discord: createMockAdapter('discord') },
        handlers: { onDirectMessage },
      });
      channels.__setAgent(mockAgent);
      await channels.initialize(makeMastra());

      const chatThread = makeChatThread({ adapter: channels.adapters.discord });
      // Sequential, not Promise.all: concurrent dispatch could pass by
      // interleaving rather than by genuine per-message isolation.
      await registeredDMWrapper!(chatThread, message);
      await registeredDMWrapper!(chatThread, message);

      expect(seen).toHaveLength(2);
      expect(seen[0]).toBeUndefined();
      // The second message must start clean — a shared context would carry the marker.
      expect(seen[1]).toBeUndefined();
      expect(seenSignalMetadata).toEqual([undefined, undefined]);

      const first = onDirectMessage.mock.calls[0]![3] as {
        requestContext: RequestContext;
        signalMetadata: Record<string, unknown>;
      };
      const second = onDirectMessage.mock.calls[1]![3] as {
        requestContext: RequestContext;
        signalMetadata: Record<string, unknown>;
      };
      expect(first.requestContext).not.toBe(second.requestContext);
      expect(first.signalMetadata).not.toBe(second.signalMetadata);

      spy.mockRestore();
    });
  });
});

describe('matchesDomain', () => {
  it('matches exact hostname', () => {
    expect(matchesDomain('https://youtube.com/watch?v=123', 'youtube.com')).toBe(true);
  });

  it('matches subdomain', () => {
    expect(matchesDomain('https://www.youtube.com/watch?v=123', 'youtube.com')).toBe(true);
  });

  it('rejects unrelated domain', () => {
    expect(matchesDomain('https://example.com/page', 'youtube.com')).toBe(false);
  });

  it('wildcard matches everything', () => {
    expect(matchesDomain('https://anything.example.org/path', '*')).toBe(true);
  });

  it('does not match partial domain names', () => {
    expect(matchesDomain('https://notyoutube.com/watch', 'youtube.com')).toBe(false);
  });
});

describe('extractUrls', () => {
  it('extracts http and https URLs', () => {
    const text = 'Check out https://example.com and http://other.org/page';
    expect(extractUrls(text)).toEqual(['https://example.com', 'http://other.org/page']);
  });

  it('returns empty array for no URLs', () => {
    expect(extractUrls('just plain text')).toEqual([]);
  });

  it('handles URLs with query params and fragments', () => {
    const text = 'Watch https://youtube.com/watch?v=abc123&t=10#section';
    const urls = extractUrls(text);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('youtube.com/watch?v=abc123');
  });

  it('extracts multiple URLs from one message', () => {
    const text = 'See https://a.com and https://b.com and https://c.com';
    expect(extractUrls(text)).toHaveLength(3);
  });

  it('stops at closing angle brackets and parens', () => {
    const text = 'Link: <https://example.com> or (https://other.com)';
    expect(extractUrls(text)).toEqual(['https://example.com', 'https://other.com']);
  });
});

/** Builds a Chat SDK `Message` from the fields a test cares about; the rest get inert defaults. */
function makeMessage(partial: Partial<Message> & Pick<Message, 'id' | 'author'>): Message {
  return {
    threadId: 'channel-1:thread-1',
    text: '',
    formatted: { type: 'root', children: [] },
    raw: {},
    attachments: [],
    metadata: { dateSent: new Date(0), edited: false },
    ...partial,
  };
}

describe('thread history', () => {
  const BASE_TIME = Date.UTC(2026, 8, 29, 10, 0, 0);
  const alice: Author = { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false };
  const bob: Author = { userId: 'U2', userName: 'bob', fullName: 'Bob', isBot: false, isMe: false };
  const bot: Author = { userId: 'B1', userName: 'otherbot', fullName: 'Other Bot', isBot: true, isMe: false };

  function historyMessage(i: number, overrides: Partial<Message> = {}) {
    return makeMessage({
      id: `h${i}`,
      text: `message ${i}`,
      author: i % 2 === 0 ? alice : bob,
      metadata: { dateSent: new Date(BASE_TIME + i * 1000), edited: false },
      ...overrides,
    });
  }

  /** `history` is oldest first; the fake thread yields it newest first like the SDK. */
  function makeChatThread(
    history: Message[],
    overrides: Record<string, unknown> = {},
    options: { forwardFetch?: ReturnType<typeof vi.fn> } = {},
  ): Thread {
    const forwardFetch = options.forwardFetch ?? vi.fn();
    return {
      id: 'channel-1:thread-1',
      channelId: 'channel-1',
      isDM: false,
      isSubscribed: vi.fn().mockResolvedValue(false),
      subscribe: vi.fn().mockResolvedValue(undefined),
      mentionUser: vi.fn((userId: string) => `<@${userId}>`),
      messages: {
        async *[Symbol.asyncIterator]() {
          for (let i = history.length - 1; i >= 0; i--) yield history[i];
        },
      },
      allMessages: {
        async *[Symbol.asyncIterator]() {
          forwardFetch();
          for (const m of history) yield m;
        },
      },
      ...overrides,
      // Intentionally partial: only the members the history path touches.
    } as unknown as Thread;
  }

  function makeMastra() {
    const db = new InMemoryDB();
    const memoryStore = new InMemoryMemory({ db });
    return {
      getStorage: () => ({ getStore: () => memoryStore }),
      getServer: () => null,
      getLogger: () => noopLogger,
    } as any;
  }

  const trigger = makeMessage({
    id: 'trigger',
    text: '@TestBot hi there',
    author: alice,
    metadata: { dateSent: new Date(BASE_TIME + 100_000), edited: false },
  });

  async function setup(options: { agent?: any; threadContext?: Record<string, unknown>; spyHook?: boolean } = {}) {
    const chatMod = await getChatModule();
    let wrapper: ((...args: any[]) => unknown) | undefined;
    vi.spyOn(chatMod.Chat.prototype as any, 'onNewMention').mockImplementation((handler: any) => {
      wrapper = handler;
    });
    const agent = options.agent ?? createMockAgent();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const channels = new AgentChannels({
      adapters: { slack: createMockAdapter('slack') },
      ...(options.threadContext ? { threadContext: options.threadContext } : {}),
    });
    channels.__setAgent(agent);
    channels.__setLogger(logger as any);
    await channels.initialize(makeMastra());

    const dispatches: any[] = [];
    vi.spyOn(channels as any, 'dispatchInboundMessage').mockImplementation(async (args: any) => {
      dispatches.push(args);
    });
    let signals: AgentSignalInput[] = [];
    const hook = vi.spyOn(channels as any, 'persistThreadHistorySignals');
    if (options.spyHook !== false) {
      hook.mockImplementation(async (args: any) => {
        signals = await args.buildSignals();
        return true;
      });
    }
    return {
      channels,
      agent,
      logger,
      hook,
      dispatches,
      signals: () => signals,
      run: (chatThread: Thread, message: Message = trigger) => {
        (chatThread as { adapter?: unknown }).adapter ??= channels.adapters.slack;
        return wrapper!(chatThread, message, { skipped: [], totalSinceLastHandler: 1 });
      },
    };
  }

  afterEach(() => vi.restoreAllMocks());

  it('persists root, gap marker and the recent window as attributed rows', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const history = Array.from({ length: 15 }, (_, i) => historyMessage(i, i === 7 ? { author: bot } : {}));
    await t.run(makeChatThread(history));

    const signals = t.signals();
    const mastraThreadId = t.dispatches[0].thread.id;
    expect(signals).toHaveLength(11);
    expect(signals.map(s => s.contents)).toEqual([
      'message 0',
      '[… 5 earlier Slack messages omitted]',
      ...Array.from({ length: 9 }, (_, i) => `message ${i + 6}`),
    ]);
    expect(signals.map(s => s.id)).toEqual([
      `thread-history:${mastraThreadId}:h0`,
      `thread-history:${mastraThreadId}:gap`,
      ...Array.from({ length: 9 }, (_, i) => `thread-history:${mastraThreadId}:h${i + 6}`),
    ]);
    for (const s of signals) {
      expect(s.type).toBe('user');
      expect(s.attributes.source).toBe('thread-history');
    }
    expect(signals[0].attributes).toEqual({
      platform: 'slack',
      messageId: 'h0',
      authorName: 'Alice',
      authorId: 'U1',
      authorMention: '<@U1>',
      source: 'thread-history',
    });
    expect(signals[0].createdAt).toEqual(new Date(BASE_TIME));
    expect(signals[1].attributes).toEqual({ platform: 'slack', source: 'thread-history', kind: 'gap', omitted: '5' });
    expect(signals[1].createdAt).toEqual(new Date(BASE_TIME + 1));
    // Platform badge without an author, so clients can tag the marker as channel context.
    expect(signals[1].providerOptions).toEqual({ mastra: { channels: { slack: {} } } });
    const botRow = signals.find(s => s.attributes.messageId === 'h7')!;
    expect(botRow.attributes).toMatchObject({ authorName: 'Other Bot', authorId: 'B1', isBot: 'true' });
    for (let i = 2; i < signals.length; i++) {
      expect(signals[i].createdAt).toEqual(history[i + 4].metadata.dateSent);
      expect(signals[i].providerOptions.mastra.channels.slack.author).toMatchObject({
        userId: history[i + 4].author.userId,
      });
    }

    expect(t.dispatches).toHaveLength(1);
    const serialized = JSON.stringify(t.dispatches[0].signalContents);
    expect(serialized).not.toContain('[Thread context');
    expect(serialized).not.toContain('message 0');
    expect(serialized).toContain('hi there');
  });

  it('includes Slack layout-block text in history rows without repeating the fallback', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const alert = historyMessage(1, {
      author: bot,
      text: '❌ Lint — failure',
      raw: {
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: '❌ Lint — failure' } },
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: 'Lint failed on `main`. <https://github.com/acme/web-app/actions/runs/1|View workflow run>',
            },
          },
          { type: 'context', elements: [{ type: 'mrkdwn', text: 'Commit: `3f8b55a`' }] },
        ],
      },
    });
    await t.run(makeChatThread([historyMessage(0), alert, historyMessage(2)]));

    expect(t.signals().map(s => s.contents)).toEqual([
      'message 0',
      [
        '❌ Lint — failure',
        'Lint failed on `main`. [View workflow run](https://github.com/acme/web-app/actions/runs/1)',
        'Commit: `3f8b55a`',
      ].join('\n\n'),
      'message 2',
    ]);
  });

  it('emits no gap and no separate root when the root falls inside the window', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    await t.run(makeChatThread(Array.from({ length: 4 }, (_, i) => historyMessage(i))));
    expect(t.signals().map(s => s.contents)).toEqual(['message 0', 'message 1', 'message 2', 'message 3']);
  });

  it('emits the root without a gap when it immediately precedes the window', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    await t.run(makeChatThread(Array.from({ length: 10 }, (_, i) => historyMessage(i))));
    const contents = t.signals().map(s => s.contents);
    expect(contents).toHaveLength(10);
    expect(contents[0]).toBe('message 0');
    expect(contents).not.toContain(expect.stringContaining('omitted'));
  });

  it('emits only the root and the gap marker when maxMessages is 1', async () => {
    const t = await setup({ threadContext: { maxMessages: 1 } });
    await t.run(makeChatThread(Array.from({ length: 5 }, (_, i) => historyMessage(i))));
    expect(t.signals().map(s => s.contents)).toEqual(['message 0', '[… 4 earlier Slack messages omitted]']);
  });

  it('falls back to monotonic timestamps for messages without a valid dateSent', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const history = Array.from({ length: 6 }, (_, i) =>
      historyMessage(i, i === 2 ? { metadata: {} } : i === 4 ? { metadata: { dateSent: new Date('nope') } } : {}),
    );
    await t.run(makeChatThread(history));
    const stamps = t.signals().map(s => (s.createdAt as Date).getTime());
    expect(stamps).toHaveLength(6);
    for (let i = 1; i < stamps.length; i++) expect(stamps[i]).toBeGreaterThan(stamps[i - 1]!);
    expect(stamps.at(-1)!).toBeLessThanOrEqual(Date.now());
  });

  it('keeps an untimestamped first row before later rows with real timestamps', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const history = Array.from({ length: 4 }, (_, i) => historyMessage(i, i === 0 ? { metadata: {} } : {}));
    await t.run(makeChatThread(history));
    const stamps = t.signals().map(s => (s.createdAt as Date).getTime());
    expect(stamps).toHaveLength(4);
    for (let i = 1; i < stamps.length; i++) expect(stamps[i]).toBeGreaterThan(stamps[i - 1]!);
    // Real timestamps are preserved; the fallback sits just before the first real one.
    expect(stamps.slice(1)).toEqual([1, 2, 3].map(i => BASE_TIME + i * 1000));
    expect(stamps[0]).toBeLessThan(BASE_TIME + 1000);
  });

  describe('omitted-count cap', () => {
    it('renders 500+ and fetches the root from the front of the thread past the cap', async () => {
      const t = await setup({ threadContext: { maxMessages: 10 } });
      const forwardFetch = vi.fn();
      await t.run(
        makeChatThread(
          Array.from({ length: 600 }, (_, i) => historyMessage(i)),
          {},
          { forwardFetch },
        ),
      );
      const signals = t.signals();
      expect(forwardFetch).toHaveBeenCalledTimes(1);
      expect(signals[0].contents).toBe('message 0');
      expect(signals[1].contents).toBe('[… 500+ earlier Slack messages omitted]');
      expect(signals[1].attributes.omitted).toBe('500+');
      expect(signals).toHaveLength(11);
    });

    it('treats exactly cap + window prior messages as a cap hit', async () => {
      const t = await setup({ threadContext: { maxMessages: 10 } });
      const forwardFetch = vi.fn();
      // 9 recent + 500 walked = the walk stops before seeing the root.
      await t.run(
        makeChatThread(
          Array.from({ length: 510 }, (_, i) => historyMessage(i)),
          {},
          { forwardFetch },
        ),
      );
      expect(forwardFetch).toHaveBeenCalledTimes(1);
      expect(t.signals()[1].contents).toBe('[… 500+ earlier Slack messages omitted]');
    });

    it('keeps the exact count when the walk reaches the root at the cap boundary', async () => {
      const t = await setup({ threadContext: { maxMessages: 10 } });
      const forwardFetch = vi.fn();
      // 9 recent + 500 walked, the 500th walked being the root itself.
      await t.run(
        makeChatThread(
          Array.from({ length: 509 }, (_, i) => historyMessage(i)),
          {},
          { forwardFetch },
        ),
      );
      expect(forwardFetch).toHaveBeenCalledTimes(1);
      expect(t.signals()[0].contents).toBe('message 0');
      expect(t.signals()[1].contents).toBe('[… 499 earlier Slack messages omitted]');
    });

    it('needs no forward fetch when the walk exhausts before the cap', async () => {
      const t = await setup({ threadContext: { maxMessages: 10 } });
      const forwardFetch = vi.fn();
      await t.run(
        makeChatThread(
          Array.from({ length: 508 }, (_, i) => historyMessage(i)),
          {},
          { forwardFetch },
        ),
      );
      expect(forwardFetch).not.toHaveBeenCalled();
      expect(t.signals()[1].contents).toBe('[… 498 earlier Slack messages omitted]');
    });
  });

  it('drops the gap marker but keeps the recent rows when the root fetch fails', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const chatThread = makeChatThread(
      Array.from({ length: 600 }, (_, i) => historyMessage(i)),
      {
        allMessages: {
          async *[Symbol.asyncIterator]() {
            throw new Error('forward boom');
          },
        },
      },
    );
    await t.run(chatThread);
    const contents = t.signals().map(s => s.contents);
    expect(contents).toHaveLength(9);
    expect(contents[0]).toBe('message 591');
    expect(t.logger.warn).toHaveBeenCalledWith(
      '[slack] Failed to fetch thread root message',
      expect.objectContaining({
        platform: 'slack',
        threadId: 'channel-1:thread-1',
        error: expect.objectContaining({ message: 'forward boom' }),
      }),
    );
  });

  it('persists nothing but still dispatches the trigger when the history walk fails', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const chatThread = makeChatThread([], {
      messages: {
        async *[Symbol.asyncIterator]() {
          throw new Error('backward boom');
        },
      },
    });
    await t.run(chatThread);
    expect(t.hook).not.toHaveBeenCalled();
    expect(t.dispatches).toHaveLength(1);
    expect(t.logger.warn).toHaveBeenCalledWith(
      '[slack] Failed to fetch thread history',
      expect.objectContaining({
        platform: 'slack',
        threadId: 'channel-1:thread-1',
        error: expect.objectContaining({ message: 'backward boom' }),
      }),
    );
  });

  it('routes history attachments like live attachments', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const png = {
      type: 'image',
      mimeType: 'image/png',
      name: 'shot.png',
      url: 'https://files.example/shot.png',
      fetchData: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    };
    const zip = {
      type: 'file',
      mimeType: 'application/zip',
      name: 'bundle.zip',
      url: 'https://files.example/bundle.zip',
    };
    const gone = {
      type: 'image',
      mimeType: 'image/jpeg',
      name: 'gone.jpg',
      url: 'https://files.example/gone.jpg',
      fetchData: vi.fn().mockRejectedValue(new Error('404')),
    };
    const history = [
      historyMessage(0, { attachments: [png] }),
      historyMessage(1, { attachments: [zip] }),
      historyMessage(2, { text: '', attachments: [gone] }),
    ];
    await t.run(makeChatThread(history));
    const [withPng, withZip, withGone] = t.signals();

    expect(withPng.contents).toEqual([
      { type: 'text', text: 'message 0' },
      { type: 'text', text: '[Attached image/png file: shot.png]' },
      {
        type: 'file',
        data: expect.stringMatching(/^data:image\/png;base64,/),
        mediaType: 'image/png',
        filename: 'shot.png',
      },
    ]);
    expect(withZip.contents).toEqual([
      { type: 'text', text: 'message 1' },
      { type: 'text', text: '[Attached file: bundle.zip (application/zip) — https://files.example/bundle.zip]' },
    ]);
    expect(withGone.contents).toEqual(expect.stringContaining('[Attachment unavailable: gone.jpg'));
  });

  it('truncates large text attachments fetched through the adapter', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const log = 'line\n'.repeat(30_000);
    const big = {
      type: 'file',
      mimeType: 'text/plain',
      name: 'server.log',
      url: 'https://files.slack.com/files-pri/T1-F1/server.log',
      fetchData: vi.fn().mockResolvedValue(Buffer.from(log)),
    };
    await t.run(makeChatThread([historyMessage(0, { attachments: [big] })]));
    const [withLog] = t.signals();

    expect(withLog.contents).toEqual([
      { type: 'text', text: 'message 0' },
      {
        type: 'text',
        text: `[Attached file: server.log (text/plain)]\n${log.slice(0, 128 * 1024)}\n[Truncated: showing the first 131072 of ${log.length} bytes]`,
      },
    ]);
  });

  it('does not download text attachments larger than the download ceiling', async () => {
    const t = await setup({ threadContext: { maxMessages: 10 } });
    const fetchData = vi.fn().mockResolvedValue(Buffer.from('never read'));
    const huge = {
      type: 'file',
      mimeType: 'text/plain',
      name: 'huge.log',
      url: 'https://files.slack.com/files-pri/T1-F1/huge.log',
      size: 500 * 1024 * 1024,
      fetchData,
    };
    await t.run(makeChatThread([historyMessage(0, { attachments: [huge] })]));
    const [withLog] = t.signals();

    expect(fetchData).not.toHaveBeenCalled();
    expect(withLog.contents).toEqual([
      { type: 'text', text: 'message 0' },
      {
        type: 'text',
        text: '[Attached file: huge.log (text/plain) — https://files.slack.com/files-pri/T1-F1/huge.log]',
      },
    ]);
  });

  it('skips the history walk for subscribed threads, DMs and maxMessages: 0', async () => {
    const subscribed = await setup();
    await subscribed.run(makeChatThread([historyMessage(0)], { isSubscribed: vi.fn().mockResolvedValue(true) }));
    expect(subscribed.hook).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    const dm = await setup();
    const dmThread = makeChatThread([historyMessage(0)], { isDM: true });
    await dm.run(dmThread);
    expect(dm.hook).not.toHaveBeenCalled();
    expect(dmThread.isSubscribed).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    const disabled = await setup({ threadContext: { maxMessages: 0 } });
    const disabledThread = makeChatThread([historyMessage(0)]);
    await disabled.run(disabledThread);
    expect(disabled.hook).not.toHaveBeenCalled();
    expect(disabledThread.isSubscribed).not.toHaveBeenCalled();
    for (const t of [subscribed, dm, disabled]) expect(t.dispatches).toHaveLength(1);
  });

  describe('base persist hook', () => {
    function persistingAgent() {
      const agent = createMockAgent();
      const memory = { saveMessages: vi.fn().mockResolvedValue(undefined) };
      agent.getMemory = vi.fn().mockResolvedValue(memory);
      agent.sendSignal = vi.fn();
      return Object.assign(agent, { memory });
    }

    it('writes every row to memory in one batch without waking the agent', async () => {
      const agent = persistingAgent();
      const t = await setup({ agent, threadContext: { maxMessages: 10 }, spyHook: false });
      await t.run(makeChatThread(Array.from({ length: 15 }, (_, i) => historyMessage(i))));

      await expect(t.hook.mock.results[0]!.value).resolves.toBe(true);
      expect(agent.sendSignal).not.toHaveBeenCalled();
      expect(agent.memory.saveMessages).toHaveBeenCalledTimes(1);
      const memory = t.dispatches[0].memory;
      const { messages } = agent.memory.saveMessages.mock.calls[0][0];
      expect(messages).toHaveLength(11);
      expect(messages.map(m => m.id)).toEqual([
        `thread-history:${memory.thread}:h0`,
        `thread-history:${memory.thread}:gap`,
        ...Array.from({ length: 9 }, (_, i) => `thread-history:${memory.thread}:h${i + 6}`),
      ]);
      for (const m of messages) {
        expect(m).toMatchObject({ role: 'signal', type: 'user', threadId: memory.thread, resourceId: memory.resource });
      }
      expect(messages[0].createdAt).toEqual(new Date(BASE_TIME));
      expect(messages[0].content.metadata.signal.attributes).toMatchObject({
        messageId: 'h0',
        source: 'thread-history',
      });
      expect(messages[1].content.metadata.signal.attributes.kind).toBe('gap');
      // The trigger itself is dispatched separately, never through the batch write.
      expect(t.dispatches).toHaveLength(1);
      expect(JSON.stringify(t.dispatches[0].signalContents)).not.toContain('[Thread context');
    });

    it('falls back to the legacy text block when the batch write fails', async () => {
      const agent = persistingAgent();
      agent.memory.saveMessages.mockRejectedValue(new Error('write boom'));
      const t = await setup({ agent, threadContext: { maxMessages: 10 }, spyHook: false });
      await t.run(makeChatThread(Array.from({ length: 15 }, (_, i) => historyMessage(i))));
      // History is only collected on the first mention, so a lost write must
      // not lose the context: the legacy block carries it on the trigger.
      await expect(t.hook.mock.results[0]!.value).resolves.toBe(false);
      expect(t.logger.warn).toHaveBeenCalledWith(
        '[slack] Failed to persist thread history messages',
        expect.objectContaining({
          platform: 'slack',
          threadId: 'channel-1:thread-1',
          messageId: 'trigger',
          rows: 11,
          error: expect.objectContaining({ message: 'write boom' }),
        }),
      );
      expect(t.dispatches).toHaveLength(1);
      const text = t.dispatches[0].signalContents as string;
      expect(text).toContain('[Thread context — messages in this thread before you joined]');
      expect(text).toContain('[… 5 earlier Slack messages omitted]');
      expect(text).toContain('(msg:h0): message 0');
    });

    it('logs and dispatches the trigger without a legacy block when building the rows fails', async () => {
      const agent = persistingAgent();
      const t = await setup({ agent, threadContext: { maxMessages: 10 }, spyHook: false });
      vi.spyOn(t.channels as any, 'buildThreadHistorySignals').mockRejectedValue(new Error('build boom'));
      await t.run(makeChatThread(Array.from({ length: 3 }, (_, i) => historyMessage(i))));
      await expect(t.hook.mock.results[0]!.value).resolves.toBe(true);
      expect(agent.memory.saveMessages).not.toHaveBeenCalled();
      expect(t.logger.warn).toHaveBeenCalledWith(
        '[slack] Failed to build thread history messages',
        expect.objectContaining({ platform: 'slack', error: expect.objectContaining({ message: 'build boom' }) }),
      );
      expect(t.dispatches).toHaveLength(1);
      expect(JSON.stringify(t.dispatches[0].signalContents)).not.toContain('[Thread context');
    });

    it('renders the legacy text block for an agent without memory', async () => {
      const agent = createMockAgent();
      agent.sendSignal = vi.fn();
      const t = await setup({ agent, threadContext: { maxMessages: 10 }, spyHook: false });
      const history = Array.from({ length: 15 }, (_, i) => historyMessage(i, i === 7 ? { author: bot } : {}));
      await t.run(makeChatThread(history));

      await expect(t.hook.mock.results[0]!.value).resolves.toBe(false);
      expect(agent.sendSignal).not.toHaveBeenCalled();
      expect(t.dispatches).toHaveLength(1);
      const text = t.dispatches[0].signalContents as string;
      expect(text.split('\n\n')[0]!.split('\n')).toEqual([
        '[Thread context — messages in this thread before you joined]',
        '[Alice (<@U1>)] (msg:h0): message 0',
        '[… 5 earlier Slack messages omitted]',
        '[Alice (<@U1>)] (msg:h6): message 6',
        '[Other Bot (<@B1>) (bot)] (msg:h7): message 7',
        ...Array.from({ length: 7 }, (_, k) => {
          const i = k + 8;
          return `[${i % 2 === 0 ? 'Alice (<@U1>)' : 'Bob (<@U2>)'}] (msg:h${i}): message ${i}`;
        }),
      ]);
      expect(text).toContain('hi there');
    });
  });
});

describe('thread history end to end', () => {
  const BASE_TIME = Date.UTC(2026, 8, 29, 11, 0, 0);
  const alice: Author = { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false };
  const bob: Author = { userId: 'U2', userName: 'bob', fullName: 'Bob', isBot: false, isMe: false };
  const bot: Author = { userId: 'B1', userName: 'otherbot', fullName: 'Other Bot', isBot: true, isMe: false };
  const THREAD_ID = 'C1:1700000000.000100';

  function fixtureMessage(i: number, overrides: Partial<Message> = {}) {
    return makeMessage({
      id: `h${i}`,
      threadId: THREAD_ID,
      text: `message ${i}`,
      author: i % 2 === 0 ? alice : bob,
      metadata: { dateSent: new Date(BASE_TIME + i * 1000), edited: false },
      ...overrides,
    });
  }

  /** Adapter whose fetchMessages pages over `prior` honoring direction/cursor/limit. */
  function createFixtureAdapter(prior: Message[]) {
    const adapter = createMockAdapter('slack');
    adapter.isDM = () => false;
    adapter.fetchMessages = vi.fn(async (_threadId: string, options: FetchOptions = {}) => {
      const pageSize = options.limit ?? 5;
      if (options.direction === 'forward') {
        const start = options.cursor ? Number(options.cursor) : 0;
        const messages = prior.slice(start, start + pageSize);
        const end = start + messages.length;
        return { messages, nextCursor: end < prior.length ? String(end) : undefined };
      }
      // backward: pages of chronological messages, newest page first
      const end = options.cursor ? Number(options.cursor) : prior.length;
      const start = Math.max(0, end - pageSize);
      return { messages: prior.slice(start, end), nextCursor: start > 0 ? String(start) : undefined };
    });
    return adapter;
  }

  async function createHarness(options: { prior: Message[]; state?: unknown } = { prior: [] }) {
    const { MockLanguageModelV2, convertArrayToReadableStream } = await import('@internal/ai-sdk-v5/test');
    const { Mastra } = await import('../../mastra');
    const { InMemoryStore } = await import('../../storage/mock');
    const { MockMemory } = await import('../../memory/mock');

    const prompts: LanguageModelV2Prompt[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        prompts.push(prompt);
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't-1' },
            { type: 'text-delta', id: 't-1', delta: 'Hello' },
            { type: 'text-end', id: 't-1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        };
      },
    });
    const storage = new InMemoryStore();
    const adapter = createFixtureAdapter(options.prior);
    const channels = new AgentChannels({
      adapters: { slack: adapter },
      threadContext: { maxMessages: 10 },
      ...(options.state ? { state: options.state } : {}),
    });
    const agent = new Agent({
      id: 'e2e-agent',
      name: 'e2e-agent',
      instructions: 'test',
      model,
      // Recall enough history for the root row to reach the prompt: memory's
      // `lastMessages` must cover root + gap + the recent window.
      memory: new MockMemory({ storage, options: { lastMessages: 50 } }),
      channels,
    });
    const mastra = new Mastra({ storage, agents: { agent } });
    await channels.initialize(mastra);

    const mention = (id: string) =>
      fixtureMessage(0, {
        id,
        text: '@TestBot what was the first message?',
        author: alice,
        metadata: { dateSent: new Date(BASE_TIME + 100_000), edited: false },
      });
    const storedRows = async () => {
      const memoryStore = await storage.getStore('memory');
      const threads = await memoryStore!.listThreads({ page: 0, perPage: 10 });
      const thread = threads.threads[0]!;
      const { messages } = await memoryStore!.listMessages({ threadId: thread.id, page: 0, perPage: 100 });
      return { thread, messages: [...messages].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt)) };
    };
    return {
      channels,
      adapter,
      prompts,
      mention,
      storedRows,
      deliver: (m: Message) => (channels.sdk as any).processMessage(adapter, THREAD_ID, m),
    };
  }

  it('persists prior thread messages as attributed rows and prompts with them before the trigger', async () => {
    const png = {
      type: 'image',
      mimeType: 'image/png',
      name: 'shot.png',
      url: 'https://files.example/shot.png',
      fetchData: vi.fn().mockResolvedValue(new Uint8Array([137, 80, 78, 71])),
    };
    const prior = Array.from({ length: 15 }, (_, i) =>
      fixtureMessage(i, i === 7 ? { author: bot } : i === 9 ? { attachments: [png] } : {}),
    );
    const h = await createHarness({ prior });
    await h.deliver(h.mention('trigger-1'));

    const { thread, messages } = await h.storedRows();
    const userRows = messages.filter(m => m.type === 'user');
    // No row carries the legacy text block; history arrives as its own rows:
    // root + gap + 9 recent + trigger.
    expect(JSON.stringify(userRows.map(m => m.content))).not.toContain('[Thread context');
    expect(userRows).toHaveLength(12);
    const attrs = (m: MastraDBMessage) => m.content.metadata?.signal?.attributes ?? {};
    expect(userRows.slice(0, 11).map(m => m.id)).toEqual([
      `thread-history:${thread.id}:h0`,
      `thread-history:${thread.id}:gap`,
      ...Array.from({ length: 9 }, (_, i) => `thread-history:${thread.id}:h${i + 6}`),
    ]);
    for (const row of userRows.slice(0, 11)) expect(attrs(row).source).toBe('thread-history');
    expect(attrs(userRows[0])).toMatchObject({ messageId: 'h0', authorName: 'Alice', authorId: 'U1' });
    expect(new Date(userRows[0]!.createdAt)).toEqual(new Date(BASE_TIME));
    expect(attrs(userRows[1])).toMatchObject({ kind: 'gap', omitted: '5' });
    expect(attrs(userRows.find(m => attrs(m).messageId === 'h7'))).toMatchObject({ isBot: 'true' });
    const trigger = userRows[11]!;
    expect(attrs(trigger).source).toBeUndefined();
    expect(attrs(trigger).messageId).toBe('trigger-1');
    expect(JSON.stringify(trigger.content)).not.toContain('[Thread context');

    // Adapter paging: backward walk for the window and count; no forward fetch needed (root reached).
    const directions = h.adapter.fetchMessages.mock.calls.map((c: [string, FetchOptions?]) => c[1]?.direction);
    expect(directions).toContain('backward');
    expect(directions).not.toContain('forward');

    // The model saw the history turns, in order, before the trigger.
    expect(h.prompts).toHaveLength(1);
    const userTurns = h.prompts[0]!.filter(m => m.role === 'user');
    const turnText = (m: (typeof userTurns)[number]) => m.content.map(p => (p.type === 'text' ? p.text : '')).join('');
    const texts = userTurns.map(turnText);
    expect(texts[0]).toContain('source="thread-history"');
    expect(texts[0]).toContain('message 0');
    expect(texts[1]).toContain('[… 5 earlier Slack messages omitted]');
    expect(texts[texts.length - 1]).toContain('what was the first message?');
    expect(texts[texts.length - 1]).not.toContain('[Thread context');
    expect(texts.join('\n').indexOf('message 0')).toBeLessThan(texts.join('\n').indexOf('what was the first message?'));
    const fileParts = userTurns.flatMap(m => m.content.filter(p => p.type === 'file'));
    expect(fileParts).toHaveLength(1);
    expect(fileParts[0].mediaType).toBe('image/png');
  });

  it('does not duplicate history rows when two deliveries race before the subscription lands', async () => {
    const prior = Array.from({ length: 15 }, (_, i) => fixtureMessage(i));
    // Subscription state that never reports subscribed, so both deliveries take the first-mention path.
    const kv = new Map<string, unknown>();
    const state = {
      isSubscribed: vi.fn().mockResolvedValue(false),
      subscribe: vi.fn().mockResolvedValue(undefined),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
      get: vi.fn(async (key: string) => kv.get(key) ?? null),
      set: vi.fn(async (key: string, value: unknown) => void kv.set(key, value)),
      setIfNotExists: vi.fn(async (key: string, value: unknown) => {
        if (kv.has(key)) return false;
        kv.set(key, value);
        return true;
      }),
      delete: vi.fn(async (key: string) => void kv.delete(key)),
      acquireLock: vi.fn().mockResolvedValue({ release: async () => {} }),
      releaseLock: vi.fn().mockResolvedValue(undefined),
      initialize: vi.fn().mockResolvedValue(undefined),
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    const h = await createHarness({ prior, state });
    await Promise.all([h.deliver(h.mention('trigger-a')), h.deliver(h.mention('trigger-b'))]);

    const { messages } = await h.storedRows();
    const historyRows = messages.filter(m => m.id.startsWith('thread-history:'));
    expect(historyRows).toHaveLength(11);
    expect(state.isSubscribed).toHaveBeenCalled();
  });
});

describe('per-sender handler runs end to end', () => {
  const BASE_TIME = Date.UTC(2026, 9, 2, 12, 0, 0);
  const THREAD_ID = 'C9:1700000000.000900';
  const userA: Author = { userId: 'user-a', userName: 'ann', fullName: 'Ann', isBot: false, isMe: false };
  const userB: Author = { userId: 'user-b', userName: 'ben', fullName: 'Ben', isBot: false, isMe: false };

  const llms: LLMock[] = [];
  afterEach(async () => {
    await Promise.all(llms.splice(0).map(llm => llm.stop()));
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => (resolve = r));
    return { promise, resolve };
  }

  async function createHarness(
    options: {
      onMessage?: 'handle' | false;
      hold?: boolean;
      skipFirstReply?: boolean;
      isDM?: boolean;
      disableDirect?: boolean;
      disableMention?: boolean;
      workspace?: Workspace;
      maxAttachmentStorageBytes?: number;
      resolveResourceId?: ResolveResourceId;
    } = {},
  ) {
    const { Mastra } = await import('../../mastra');
    const { InMemoryStore } = await import('../../storage/mock');
    const { MockMemory } = await import('../../memory/mock');

    const llm = new LLMock({ port: 0 });
    await llm.start();
    llms.push(llm);
    llm.onMessage(/[\s\S]*/, { content: 'Hello' });
    const model = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` }).chat(
      'gpt-4o-mini',
    );
    const storage = new InMemoryStore();
    const adapter = createMockAdapter('slack');
    adapter.isDM = () => options.isDM ?? false;
    adapter.fetchMessages = vi.fn().mockResolvedValue({ messages: [], nextCursor: undefined });

    const invocations: [wrapper: 'mention' | 'subscribed' | 'message' | 'direct', id: string][] = [];
    const contexts: RequestContext[] = [];
    const held = deferred();
    const entered = deferred();
    const handle =
      (wrapper: 'mention' | 'subscribed' | 'message' | 'direct'): ChannelHandler =>
      async (thread, message, defaultHandler, ctx) => {
        invocations.push([wrapper, message.id]);
        contexts.push(ctx.requestContext);
        // Host refusal: sender B gets nothing dispatched, nothing thrown.
        if (message.author.userId === 'user-b') return;
        ctx.requestContext.set('tenant', message.author.userId);
        if (options.hold !== false && message.id === 'A1') {
          entered.resolve();
          await held.promise; // keep the SDK lock held so later messages queue
        }
        if (options.skipFirstReply && message.id === 'A1') return;
        await defaultHandler(thread, message);
        // The default handler subscribes fire-and-forget; await it so the
        // queue drain routes the batch to onSubscribedMessage deterministically.
        if (wrapper === 'mention') await thread.subscribe();
      };

    const channels = new AgentChannels({
      adapters: { slack: adapter },
      chatOptions: { concurrency: { strategy: 'queue' } },
      ...(options.maxAttachmentStorageBytes !== undefined
        ? { maxAttachmentStorageBytes: options.maxAttachmentStorageBytes }
        : {}),
      ...(options.resolveResourceId ? { resolveResourceId: options.resolveResourceId } : {}),
      handlers: {
        onDirectMessage: options.disableDirect ? false : handle('direct'),
        onMention: options.disableMention ? false : handle('mention'),
        onSubscribedMessage: handle('subscribed'),
        onMessage: options.onMessage === 'handle' ? handle('message') : options.onMessage,
      },
    });
    const agent = new Agent({
      id: 'runs-agent',
      name: 'runs-agent',
      instructions: ({ requestContext }) =>
        `tenant=${requestContext.get('tenant') ?? 'none'} event=${requestContext.get<ChannelContext>('channel')?.eventType}`,
      model,
      memory: new MockMemory({ storage, options: { lastMessages: 50 } }),
      channels,
      ...(options.workspace ? { workspace: options.workspace } : {}),
    });
    const mastra = new Mastra({ storage, agents: { agent } });
    await channels.initialize(mastra);
    const sdk = channels.sdk;
    if (!sdk) throw new Error('Channel SDK was not initialized');

    const msg = (id: string, text: string, author: Author, offset: number) =>
      makeMessage({
        id,
        threadId: THREAD_ID,
        text,
        author,
        metadata: { dateSent: new Date(BASE_TIME + offset), edited: false },
      });
    return {
      contexts,
      sdk,
      adapter,
      // Chat-completion messages of each request the agent sent to the model.
      get prompts() {
        return llm.getRequests().map(request => request.body?.messages ?? []);
      },
      invocations,
      held,
      entered,
      msg,
      deliver: (m: Message) => sdk.processMessage(adapter, THREAD_ID, m),
    };
  }

  it('opts in to unmentioned messages and reuses the agent reply and subscription path (#27060)', async () => {
    const h = await createHarness({ onMessage: 'handle', hold: false });
    await h.deliver(h.msg('question', 'How can I get support?', userA, 0));
    expect(h.invocations).toEqual([['message', 'question']]);
    expect(h.prompts).toHaveLength(1);
    expect(JSON.stringify(h.prompts[0])).toContain('How can I get support?');
    expect(JSON.stringify(h.prompts[0])).toContain('event=message');
    expect(JSON.stringify([...h.adapter.postMessage.mock.calls, ...h.adapter.editMessage.mock.calls])).toContain(
      'Hello',
    );
    expect(await h.sdk.getState().isSubscribed(THREAD_ID)).toBe(true);
    await h.deliver(h.msg('follow-up', 'Thanks, another question', userA, 1000));
    expect(h.invocations).toEqual([
      ['message', 'question'],
      ['subscribed', 'follow-up'],
    ]);
    expect(JSON.stringify(h.prompts.at(-1))).toContain('event=mention');
  });

  it.each([undefined, false] as const)('ignores unmentioned messages when onMessage is %s', async onMessage => {
    const h = await createHarness({ onMessage, hold: false });
    await h.deliver(h.msg('ignored', 'No mention here', userA, 0));
    expect(h.invocations).toEqual([]);
    expect(h.prompts).toEqual([]);
    expect(h.adapter.postMessage).not.toHaveBeenCalled();
    await h.deliver(h.msg('mention', '@TestBot help', userA, 1000));
    expect(h.invocations).toEqual([['mention', 'mention']]);
    expect(JSON.stringify(h.prompts[0])).toContain('event=mention');
  });

  it('routes mentions before the opt-in unmentioned handler', async () => {
    const h = await createHarness({ onMessage: 'handle', hold: false });
    await h.deliver(h.msg('mention', '@TestBot help', userA, 0));
    expect(h.invocations).toEqual([['mention', 'mention']]);
    expect(h.prompts).toHaveLength(1);
  });

  it.each([false, true])('keeps DMs on their existing route with direct handling disabled=%s', async disableDirect => {
    const h = await createHarness({ onMessage: 'handle', hold: false, isDM: true, disableDirect });
    await h.deliver(h.msg('dm', 'A private question', userA, 0));
    expect(h.invocations).toEqual([[disableDirect ? 'mention' : 'direct', 'dm']]);
    expect(h.prompts).toHaveLength(1);
    expect(JSON.stringify(h.prompts[0])).toContain('event=message');
  });

  it('ignores DMs when direct and mention handling are disabled, even with onMessage', async () => {
    const h = await createHarness({
      onMessage: 'handle',
      hold: false,
      isDM: true,
      disableDirect: true,
      disableMention: true,
    });
    await h.deliver(h.msg('dm', 'A private question', userA, 0));
    expect(h.invocations).toEqual([]);
    expect(h.prompts).toEqual([]);
  });

  it('separates senders and preserves skipped text in unmentioned message batches', async () => {
    const h = await createHarness({ onMessage: 'handle', skipFirstReply: true });
    const first = h.deliver(h.msg('A1', 'Hold without subscribing', userA, 0));
    try {
      await h.entered.promise;
      await h.deliver(h.msg('B1', 'Refused sender', userB, 1000));
      await h.deliver(h.msg('A2', 'First question', userA, 2000));
      await h.deliver(h.msg('A3', 'Second question', userA, 3000));
    } finally {
      h.held.resolve();
      await first;
    }
    expect(h.invocations).toEqual([
      ['message', 'A1'],
      ['message', 'B1'],
      ['message', 'A3'],
    ]);
    expect(new Set(h.contexts).size).toBe(3);
    expect(h.prompts).toHaveLength(1);
    const prompt = JSON.stringify(h.prompts[0]);
    expect(prompt).toContain('First question');
    expect(prompt).toContain('Second question');
    expect(prompt).not.toContain('Refused sender');
    expect(prompt).toContain('tenant=user-a event=message');
  }, 20_000);

  it.each(['handle', undefined, false] as const)(
    'routes mixed queued sender runs with onMessage=%s (#27060)',
    async onMessage => {
      const h = await createHarness({ onMessage, skipFirstReply: true });
      const first = h.deliver(h.msg('A1', '@TestBot hold without subscribing', userA, 0));
      try {
        await h.entered.promise;
        await h.deliver(h.msg('A2', '@TestBot help with support', userA, 1000));
        await h.deliver(h.msg('A3', 'More detail for my mention', userA, 2000));
        await h.deliver(h.msg('B1', 'An unmentioned message to filter', userB, 3000));
        await h.deliver(h.msg('A4', 'A separate unmentioned question', userA, 4000));
      } finally {
        h.held.resolve();
        await first;
      }
      // Without onMessage, unmentioned runs keep reaching onMention as on main.
      const unmentioned = onMessage === 'handle' ? 'message' : 'mention';
      expect(h.invocations).toEqual([
        ['mention', 'A1'],
        ['mention', 'A3'],
        [unmentioned, 'B1'],
        [unmentioned, 'A4'],
      ]);
      expect(h.prompts).toHaveLength(2);
      expect(JSON.stringify(h.prompts[0])).toContain('help with support');
      expect(JSON.stringify(h.prompts[0])).toContain('More detail for my mention');
      expect(JSON.stringify(h.prompts[0])).toContain('event=mention');
      expect(JSON.stringify(h.prompts[1])).toContain('A separate unmentioned question');
      expect(JSON.stringify(h.prompts[1])).toContain(`event=${unmentioned}`);
      expect(JSON.stringify(h.prompts)).not.toContain('An unmentioned message to filter');
    },
    20_000,
  );

  it.each(['mention first', 'mention last'] as const)(
    'keeps disabled mention runs out of the unmentioned handler in a mixed queue (%s)',
    async order => {
      const h = await createHarness({ onMessage: 'handle', disableMention: true, skipFirstReply: true });
      const first = h.deliver(h.msg('A1', 'Hold without subscribing', userA, 0));
      try {
        await h.entered.promise;
        const mention = h.msg('B1', '@TestBot this mention is disabled', userB, 1000);
        const unmentioned = h.msg('A2', 'An unmentioned question', userA, 2000);
        // The SDK routes a batch by its last message, so a trailing mention
        // takes the mention route even though onMention is disabled.
        for (const m of order === 'mention first' ? [mention, unmentioned] : [unmentioned, mention]) await h.deliver(m);
      } finally {
        h.held.resolve();
        await first;
      }
      expect(h.invocations).toEqual([
        ['message', 'A1'],
        ['message', 'A2'],
      ]);
      expect(h.prompts).toHaveLength(1);
      expect(JSON.stringify(h.prompts[0])).toContain('An unmentioned question');
      expect(JSON.stringify(h.prompts[0])).toContain('event=message');
      expect(JSON.stringify(h.prompts[0])).not.toContain('this mention is disabled');
    },
    20_000,
  );

  it("calls the custom handler once per sender turn with that turn's context", async () => {
    const h = await createHarness();
    try {
      const first = h.deliver(h.msg('A1', '@TestBot start', userA, 0));
      await h.entered.promise;
      await h.deliver(h.msg('B1', 'b text', userB, 1000));
      await h.deliver(h.msg('A2', 'a follow-up', userA, 2000));
      expect(h.invocations).toEqual([['mention', 'A1']]);
      h.held.resolve();
      await first;
    } finally {
      h.held.resolve();
    }

    expect(h.invocations).toEqual([
      ['mention', 'A1'],
      ['subscribed', 'B1'],
      ['subscribed', 'A2'],
    ]);
    const textOf = (p: ChatMessage[], role: ChatMessage['role']) =>
      p
        .filter(m => m.role === role)
        .map(m => JSON.stringify(m.content))
        .join('\n');
    const lastUserText = (p: ChatMessage[]) => textOf(p.filter(m => m.role === 'user').slice(-1), 'user');
    const systemText = (p: ChatMessage[]) => textOf(p, 'system');
    expect(h.prompts.some(p => lastUserText(p).includes('b text'))).toBe(false);
    const followUp = h.prompts.find(p => lastUserText(p).includes('a follow-up'));
    expect(followUp).toBeDefined();
    expect(systemText(followUp!)).toContain('tenant=user-a');
  }, 20_000);

  it('gives the model the contents of text attachments that need an authenticated fetch (#28854)', async () => {
    const h = await createHarness({ hold: false });
    // Slack hands Core a private URL that only works with a bot token, plus a
    // fetchData callback that carries the token.
    const privateUrl = (name: string) => `https://files.slack.com/files-pri/T1-F1/${name}`;
    const notes = {
      type: 'file' as const,
      mimeType: 'text/plain',
      name: 'notes.txt',
      url: privateUrl('notes.txt'),
      fetchData: vi.fn().mockResolvedValue(Buffer.from('deploy window: Friday 14:00 UTC\n')),
    };
    const csv = {
      type: 'file' as const,
      mimeType: 'text/csv',
      name: 'metrics.csv',
      url: privateUrl('metrics.csv'),
      fetchData: vi.fn().mockResolvedValue(Buffer.from('id,value\nlatency_p99,412\n')),
    };
    const deleted = {
      type: 'file' as const,
      mimeType: 'application/json',
      name: 'gone.json',
      url: privateUrl('gone.json'),
      fetchData: vi.fn().mockRejectedValue(new Error('file_not_found')),
    };
    await h.deliver(
      makeMessage({
        id: 'files',
        threadId: THREAD_ID,
        text: '@TestBot please read these',
        author: userA,
        attachments: [notes, csv, deleted],
        metadata: { dateSent: new Date(BASE_TIME), edited: false },
      }),
    );

    expect(h.prompts).toHaveLength(1);
    const userTurn = JSON.stringify((h.prompts[0] ?? []).filter(m => m.role === 'user'));
    expect(userTurn).toContain('[Attached file: notes.txt (text/plain)]\\ndeploy window: Friday 14:00 UTC');
    expect(userTurn).toContain('[Attached file: metrics.csv (text/csv)]\\nid,value\\nlatency_p99,412');
    expect(userTurn).toContain('[Attachment unavailable: gone.json (application/json)');
    expect(userTurn).not.toContain('files.slack.com');
  });

  describe('binary attachments that need an authenticated fetch (#28907)', () => {
    const tempDirs: string[] = [];
    afterEach(async () => {
      await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    });

    const privateUrl = (name: string) => `https://files.slack.com/files-pri/T1-F1/${name}`;
    const binary = (name: string, mimeType: string, fetchData?: () => Promise<Buffer>, size?: number) => ({
      type: 'file' as const,
      mimeType,
      name,
      url: privateUrl(name),
      ...(size !== undefined ? { size } : {}),
      ...(fetchData ? { fetchData: vi.fn(fetchData) } : {}),
    });
    const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

    async function deliverFiles(h: Awaited<ReturnType<typeof createHarness>>, attachments: unknown[]) {
      await h.deliver(
        makeMessage({
          id: 'files',
          threadId: THREAD_ID,
          text: '@TestBot please open these',
          author: userA,
          attachments: attachments as Message['attachments'],
          metadata: { dateSent: new Date(BASE_TIME), edited: false },
        }),
      );
      expect(h.prompts).toHaveLength(1);
      return JSON.stringify((h.prompts[0] ?? []).filter(m => m.role === 'user'));
    }

    it('saves fetched bytes to the agent workspace and gives the model the path instead of the private URL', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(dir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) }),
      });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const docx = binary(
        'spec.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        async () => Buffer.from('PK docx body'),
      );
      const userTurn = await deliverFiles(h, [zip, docx]);

      const zipPath = userTurn.match(/report\.zip \(application\/zip\) — saved in the workspace at ([^\]\\]+)\]/)?.[1];
      const docxPath = userTurn.match(/spec\.docx \([^)]+\) — saved in the workspace at ([^\]\\]+)\]/)?.[1];
      expect(zipPath).toMatch(/^channel-attachments\/[0-9a-f]+\/report\.zip$/);
      expect(docxPath).toMatch(/^channel-attachments\/[0-9a-f]+\/spec\.docx$/);
      expect(await readFile(join(dir, zipPath!))).toEqual(ZIP_BYTES);
      expect((await readFile(join(dir, docxPath!))).toString()).toBe('PK docx body');
      expect(userTurn).not.toContain('files.slack.com');
    });

    it('keeps the URL description when the file cannot be saved', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(dir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) }),
      });
      const oversized = binary('huge.zip', 'application/zip', async () => ZIP_BYTES, 500 * 1024 * 1024);
      const unreportedHuge = binary('unsized.zip', 'application/zip', async () => Buffer.alloc(10 * 1024 * 1024 + 1));
      const failing = binary('gone.zip', 'application/zip', async () => {
        throw new Error('file_not_found');
      });
      // Public-CDN adapters without fetchData keep working links.
      const publicOnly = { ...binary('public.zip', 'application/zip'), url: 'https://cdn.example.com/public.zip' };
      const userTurn = await deliverFiles(h, [oversized, unreportedHuge, failing, publicOnly]);

      expect(oversized.fetchData).not.toHaveBeenCalled();
      expect(unreportedHuge.fetchData).toHaveBeenCalledTimes(1);
      expect(failing.fetchData).toHaveBeenCalledTimes(1);
      expect(userTurn).toContain(`[Attached file: huge.zip (application/zip) — ${privateUrl('huge.zip')}]`);
      expect(userTurn).toContain(`[Attached file: unsized.zip (application/zip) — ${privateUrl('unsized.zip')}]`);
      expect(userTurn).toContain(`[Attached file: gone.zip (application/zip) — ${privateUrl('gone.zip')}]`);
      expect(userTurn).toContain('[Attached file: public.zip (application/zip) — https://cdn.example.com/public.zip]');
      expect(userTurn).not.toContain('saved in the workspace');
      expect(await readdir(dir)).toEqual([]);
    });

    it('does not download binary attachments when the agent has no workspace', async () => {
      const h = await createHarness({ hold: false });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [zip]);

      expect(zip.fetchData).not.toHaveBeenCalled();
      expect(userTurn).toContain(`[Attached file: report.zip (application/zip) — ${privateUrl('report.zip')}]`);
    });

    it('saves to a filesystem the workspace resolves per request', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(dir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({ filesystem: () => new LocalFilesystem({ basePath: dir }) }),
      });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [zip]);

      const zipPath = userTurn.match(/report\.zip \(application\/zip\) — saved in the workspace at ([^\]\\]+)\]/)?.[1];
      expect(zipPath).toMatch(/^channel-attachments\/[0-9a-f]+\/report\.zip$/);
      expect(await readFile(join(dir, zipPath!))).toEqual(ZIP_BYTES);
    });

    it('resolves the filesystem with the channel already in the request context', async () => {
      const root = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(root);
      const seen: Array<string | undefined> = [];
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({
          filesystem: ({ requestContext }) => {
            const channel = requestContext.get('channel');
            const channelId =
              channel && typeof channel === 'object' && 'channelId' in channel && typeof channel.channelId === 'string'
                ? channel.channelId
                : undefined;
            seen.push(channelId);
            return new LocalFilesystem({ basePath: join(root, channelId ? 'per-channel' : 'no-channel') });
          },
        }),
      });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [zip]);

      const zipPath = userTurn.match(/report\.zip \(application\/zip\) — saved in the workspace at ([^\]\\]+)\]/)?.[1];
      expect(zipPath).toBeDefined();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
      expect(await readdir(root)).toEqual(['per-channel']);
      expect(await readFile(join(root, 'per-channel', zipPath!))).toEqual(ZIP_BYTES);
    });

    it('sets the channel in the request context before resolveResourceId runs', async () => {
      const seen: unknown[] = [];
      const h = await createHarness({
        hold: false,
        resolveResourceId: ({ requestContext, defaultResourceId }) => {
          seen.push(requestContext.get('channel'));
          return defaultResourceId;
        },
      });
      await deliverFiles(h, []);

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ platform: 'slack', channelId: expect.any(String) });
    });

    it('saves into the first writable mount of a mounted workspace', async () => {
      const codeDir = await mkdtemp(join(tmpdir(), 'channel-attachments-code-'));
      const dataDir = await mkdtemp(join(tmpdir(), 'channel-attachments-data-'));
      tempDirs.push(codeDir, dataDir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({
          mounts: {
            '/code': new LocalFilesystem({ basePath: codeDir, readOnly: true }),
            '/data': new LocalFilesystem({ basePath: dataDir }),
          },
        }),
      });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [zip]);

      const zipPath = userTurn.match(/report\.zip \(application\/zip\) — saved in the workspace at ([^\]\\]+)\]/)?.[1];
      expect(zipPath).toMatch(/^\/data\/channel-attachments\/[0-9a-f]+\/report\.zip$/);
      expect(await readFile(join(dataDir, zipPath!.slice('/data/'.length)))).toEqual(ZIP_BYTES);
      expect(await readdir(codeDir)).toEqual([]);
    });

    it('follows the workspace write-file policy before saving', async () => {
      for (const tools of [
        { [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: { enabled: false } },
        { [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: { requireApproval: true } },
        { requireApproval: true },
      ]) {
        const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
        tempDirs.push(dir);
        const h = await createHarness({
          hold: false,
          workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }), tools }),
        });
        const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
        const userTurn = await deliverFiles(h, [zip]);

        expect(userTurn).toContain(`[Attached file: report.zip (application/zip) — ${privateUrl('report.zip')}]`);
        expect(zip.fetchData).not.toHaveBeenCalled();
        expect(await readdir(dir)).toEqual([]);
      }
    });

    it('saves into a root mount when no other mount is writable', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-root-'));
      const codeDir = await mkdtemp(join(tmpdir(), 'channel-attachments-code-'));
      tempDirs.push(dir, codeDir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({
          mounts: {
            '/': new LocalFilesystem({ basePath: dir }),
            '/code': new LocalFilesystem({ basePath: codeDir, readOnly: true }),
          },
        }),
      });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [zip]);

      const zipPath = userTurn.match(/report\.zip \(application\/zip\) — saved in the workspace at ([^\]\\]+)\]/)?.[1];
      expect(zipPath).toMatch(/^\/channel-attachments\/[0-9a-f]+\/report\.zip$/);
      expect(await readFile(join(dir, zipPath!))).toEqual(ZIP_BYTES);
      expect(await readdir(codeDir)).toEqual([]);
    });

    it('prefers another writable mount over a root mount', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-root-'));
      const dataDir = await mkdtemp(join(tmpdir(), 'channel-attachments-data-'));
      tempDirs.push(dir, dataDir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({
          mounts: {
            '/': new LocalFilesystem({ basePath: dir }),
            '/data': new LocalFilesystem({ basePath: dataDir }),
          },
        }),
      });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [zip]);

      expect(userTurn).toMatch(/saved in the workspace at \/data\/channel-attachments\/[0-9a-f]+\/report\.zip\]/);
      expect(await readdir(dir)).toEqual([]);
    });

    it('keeps attachments without a URL apart when they share a name, type and size', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(dir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) }),
      });
      const withoutUrl = (bytes: string) => {
        const { url: _url, ...att } = binary('data.bin', 'application/octet-stream', async () => Buffer.from(bytes), 4);
        return att;
      };
      const userTurn = await deliverFiles(h, [withoutUrl('AAAA'), withoutUrl('BBBB')]);

      const paths = [
        ...userTurn.matchAll(/data\.bin \(application\/octet-stream\) — saved in the workspace at ([^\]\\]+)\]/g),
      ].map(m => m[1]!);
      expect(paths).toHaveLength(2);
      expect(paths[0]).not.toBe(paths[1]);
      expect((await readFile(join(dir, paths[0]!))).toString()).toBe('AAAA');
      expect((await readFile(join(dir, paths[1]!))).toString()).toBe('BBBB');
    });

    const savedPaths = (userTurn: string) =>
      [...userTurn.matchAll(/saved in the workspace at ([^\]\\]+)\]/g)].map(m => m[1]!);
    async function listFiles(root: string, sub = ''): Promise<string[]> {
      const entries = await readdir(join(root, sub), { withFileTypes: true });
      const nested = await Promise.all(
        entries.map(e => (e.isDirectory() ? listFiles(root, join(sub, e.name)) : [join(sub, e.name)])),
      );
      return nested.flat().sort();
    }

    it('stops saving once channel-attachments reaches the default 100 MiB limit', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(dir);
      // Earlier attachments already fill the folder to 4 bytes under the limit (sparse file).
      await mkdir(join(dir, 'channel-attachments', 'earlier'), { recursive: true });
      const seed = join('channel-attachments', 'earlier', 'old.bin');
      await writeFile(join(dir, seed), '');
      await truncate(join(dir, seed), 100 * 1024 * 1024 - 4);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) }),
      });
      const fits = binary('fits.bin', 'application/octet-stream', async () => Buffer.from('FITS'), 4);
      const declared = binary('declared.zip', 'application/zip', async () => ZIP_BYTES, ZIP_BYTES.length);
      const undeclared = binary('undeclared.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [fits, declared, undeclared]);

      const [fitsPath] = savedPaths(userTurn);
      expect(savedPaths(userTurn)).toEqual([expect.stringMatching(/^channel-attachments\/[0-9a-f]+\/fits\.bin$/)]);
      expect(declared.fetchData).not.toHaveBeenCalled();
      expect(undeclared.fetchData).toHaveBeenCalledTimes(1);
      expect(userTurn).toContain(`[Attached file: declared.zip (application/zip) — ${privateUrl('declared.zip')}]`);
      expect(userTurn).toContain(`[Attached file: undeclared.zip (application/zip) — ${privateUrl('undeclared.zip')}]`);
      expect(await listFiles(dir)).toEqual([fitsPath, seed].sort());
    });

    it('honours a custom maxAttachmentStorageBytes', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(dir);
      const h = await createHarness({
        hold: false,
        maxAttachmentStorageBytes: 10,
        workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) }),
      });
      const first = binary('first.zip', 'application/zip', async () => ZIP_BYTES);
      const second = binary('second.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [first, second]);

      const saved = savedPaths(userTurn);
      expect(saved).toEqual([expect.stringMatching(/^channel-attachments\/[0-9a-f]+\/first\.zip$/)]);
      expect(userTurn).toContain(`[Attached file: second.zip (application/zip) — ${privateUrl('second.zip')}]`);
      expect(await listFiles(dir)).toEqual(saved);
    });

    it('keeps a path-like file name inside its attachment folder', async () => {
      const root = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(root);
      const dir = join(root, 'workspace');
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir }) }),
      });
      const evil = binary('../../escape.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [evil]);

      const [savedPath] = savedPaths(userTurn);
      expect(savedPath).toMatch(/^channel-attachments\/[0-9a-f]+\/_\.\._escape\.zip$/);
      expect(await readFile(join(dir, savedPath!))).toEqual(ZIP_BYTES);
      expect(await readdir(root)).toEqual(['workspace']);
    });

    it('keeps the URL description when the workspace is read-only', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'channel-attachments-'));
      tempDirs.push(dir);
      const h = await createHarness({
        hold: false,
        workspace: new Workspace({ filesystem: new LocalFilesystem({ basePath: dir, readOnly: true }) }),
      });
      const zip = binary('report.zip', 'application/zip', async () => ZIP_BYTES);
      const userTurn = await deliverFiles(h, [zip]);

      expect(zip.fetchData).not.toHaveBeenCalled();
      expect(userTurn).toContain(`[Attached file: report.zip (application/zip) — ${privateUrl('report.zip')}]`);
      expect(await readdir(dir)).toEqual([]);
    });
  });
});
