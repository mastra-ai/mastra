import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import z from 'zod';

import { Agent } from '../../agent';
import { MessageList } from '../../agent/message-list';
import { AgentController } from '../../agent-controller/agent-controller';
import { createMockWorkspace } from '../../agent-controller/test-utils';
import type { AgentControllerEvent } from '../../agent-controller/types';
import { FGADeniedError } from '../../auth/ee/fga-check';
import type { IFGAProvider } from '../../auth/ee/interfaces/fga';
import type { MastraModelConfig } from '../../llm';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import type { AgentControllerChannels } from '../agent-controller-channels';
import { ChannelSessionRejectedError } from '../errors';

// Minimal mock adapter satisfying the Chat SDK Adapter interface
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
    // Must agree with createChatThread's channelId derivation: the SDK builds
    // threads for action events via this hook, and the mapped-thread lookup
    // filters on channel_externalChannelId.
    channelIdFromThreadId: vi.fn((id: string) => id.split(':')[0]),
    renderFormatted: vi.fn((text: string) => text),
    fetchThread: vi.fn().mockResolvedValue(null),
    startTyping: vi.fn().mockResolvedValue(undefined),
    parseMessage: vi.fn((raw: unknown) => raw),
    userName: 'TestBot',
  } as any;
}

function createTextStreamModel(responseText: string) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: responseText },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
    }),
  });
}

/**
 * Two-phase model for approval flows: the first stream emits a tool call
 * (which parks controller runs at the approval gate), every later stream
 * emits `finalText`.
 */
function createApprovalFlowModel({ toolName = 'deployTool', finalText = 'Deployed successfully.' } = {}) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call += 1;
      const chunks: any[] =
        call === 1
          ? [
              { type: 'stream-start' as const, warnings: [] },
              { type: 'response-metadata' as const, id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
              {
                type: 'tool-call' as const,
                toolCallId: 'call-1',
                toolName,
                input: '{"action":"prod"}',
                providerExecuted: false,
              },
              {
                type: 'finish' as const,
                finishReason: 'tool-calls' as const,
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]
          : [
              { type: 'stream-start' as const, warnings: [] },
              {
                type: 'response-metadata' as const,
                id: `id-${call}`,
                modelId: 'mock-model-id',
                timestamp: new Date(0),
              },
              { type: 'text-start' as const, id: 'text-1' },
              { type: 'text-delta' as const, id: 'text-1', delta: finalText },
              { type: 'text-end' as const, id: 'text-1' },
              {
                type: 'finish' as const,
                finishReason: 'stop' as const,
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream(chunks),
      };
    },
  });
}

function createDeployTool() {
  const executeSpy = vi.fn(async (input: { action: string }) => ({ deployed: input.action }));
  const tool = createTool({
    id: 'deployTool',
    description: 'Deploys the given target',
    inputSchema: z.object({ action: z.string() }),
    execute: executeSpy as any,
  });
  return { tool, executeSpy };
}

async function createSetup({
  responseText = 'Hello from the controller!',
  model,
  tools,
  toolDisplay,
  stateSchema,
  agentMemory,
  onSessionStart,
  resolveSession,
  onStaleToolApproval,
  instructions,
  storage = new InMemoryStore(),
  platform = 'discord',
}: {
  storage?: InMemoryStore;
  platform?: string;
  responseText?: string;
  instructions?: () => Promise<string>;
  model?: MastraModelConfig;
  tools?: Record<string, any>;
  toolDisplay?: 'text';
  stateSchema?: z.ZodTypeAny;
  /** Memory for the mode agent — required for signal persistence assertions. */
  agentMemory?: MockMemory;
  onSessionStart?: (ctx: any) => void | Promise<void>;
  resolveSession?: (ctx: any) => any;
  onStaleToolApproval?: (ctx: any) => void | Promise<void>;
} = {}) {
  const adapter = createMockAdapter(platform);
  const agent = new Agent({
    id: 'mode-agent',
    name: 'mode-agent',
    model: model ?? createTextStreamModel(responseText),
    instructions: instructions ?? 'You are a test agent.',
    ...(tools ? { tools } : {}),
    ...(agentMemory ? { memory: agentMemory } : {}),
  });
  const controller = new AgentController({
    workspace: createMockWorkspace(),
    id: 'ctrl-1',
    storage,
    resourceId: 'ctrl-resource',
    modes: [{ id: 'build', agent, defaultModelId: 'anthropic/claude-opus-4-7' }],
    defaultModeId: 'build',
    channels: {
      adapters: { [platform]: toolDisplay ? { adapter, toolDisplay } : adapter },
      ...(onSessionStart ? { onSessionStart } : {}),
      ...(resolveSession ? { resolveSession } : {}),
      ...(onStaleToolApproval ? { onStaleToolApproval } : {}),
    },
    ...(stateSchema ? { stateSchema } : {}),
  });
  await controller.init();
  const mastra = controller.getMastra()!;
  await mastra.startWorkers();
  const channels = controller.getChannels()! as AgentControllerChannels;
  await channels.initialize(mastra);
  return { adapter, agent, controller, mastra, channels };
}

function createChatThread(adapter: any, threadId: string, { isDM = true }: { isDM?: boolean } = {}) {
  return {
    id: threadId,
    channelId: threadId.split(':')[0],
    isDM,
    adapter,
    isSubscribed: vi.fn().mockResolvedValue(true),
    subscribe: vi.fn().mockResolvedValue(undefined),
    mentionUser: vi.fn((userId: string) => `<@${userId}>`),
    messages: (async function* () {})(),
    post: vi.fn().mockResolvedValue({ id: 'posted-1', text: '' }),
    startTyping: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function createMessage(id: string, text: string) {
  return {
    id,
    text,
    author: { userId: 'user-1', userName: 'caleb', fullName: 'Caleb Barnes' },
    attachments: [],
  } as any;
}

async function waitFor(cond: () => boolean, { timeoutMs = 15_000, what = 'condition' } = {}) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function postedText(chatThread: any): string {
  return JSON.stringify(chatThread.post.mock.calls);
}

/**
 * Simulate a platform button click through the real Chat SDK action pipeline
 * (`processAction` → `handleActionEvent` → the base class's onAction handler
 * → the controller dispatch seams).
 */
async function simulateAction(channels: AgentControllerChannels, adapter: any, threadId: string, actionId: string) {
  await (channels.sdk as any).processAction({
    actionId,
    adapter,
    messageId: 'posted-1',
    threadId,
    user: { userId: 'user-1', userName: 'caleb', fullName: 'Caleb Barnes' },
    raw: {},
  });
}

/** Text posted anywhere: the inbound mock thread or SDK-built action threads. */
function allPostedText(adapter: any, chatThread: any): string {
  return JSON.stringify([...chatThread.post.mock.calls, ...adapter.postMessage.mock.calls]);
}

async function getChannelThreads(mastra: any, externalThreadId: string) {
  const memoryStore = await mastra.getStorage()!.getStore('memory');
  const { threads } = await memoryStore!.listThreads({
    filter: { metadata: { channel_externalThreadId: externalThreadId } },
    perPage: 10,
  });
  return threads;
}

describe('AgentControllerChannels', () => {
  it('routes an inbound message into a controller session and renders the reply through the output processor', async () => {
    const { adapter, controller, mastra, channels } = await createSetup();
    const chatThread = createChatThread(adapter, 'chan-1:t-1');

    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-1', 'hello controller'),
      mastra,
      new RequestContext(),
    );

    // One durable session keyed `channel:{platform}:{externalThreadId}`
    const session = await controller.getSession('channel:chan-1:t-1');
    expect(session).toBeDefined();

    // The mapped Mastra thread carries channel metadata and the derived owner
    const threads = await getChannelThreads(mastra, 'chan-1:t-1');
    expect(threads).toHaveLength(1);
    expect(threads[0]!.resourceId).toBe('channel:chan-1:t-1');
    expect(threads[0]!.metadata).toMatchObject({
      channel_platform: 'discord',
      channel_externalThreadId: 'chan-1:t-1',
      channel_externalChannelId: 'chan-1',
    });

    // The session is bound to the mapped thread
    expect(session!.thread.getId()).toBe(threads[0]!.id);

    // Load-bearing assertion: the run's output reaches the platform through
    // ChatChannelOutputProcessor — the requestContext keys set by the channels
    // layer survived buildRequestContext into the run.
    await waitFor(() => postedText(chatThread).includes('Hello from the controller!'), {
      what: 'agent reply posted to chat thread',
    });
  }, 30_000);

  it('stamps newly mapped threads with the controller id as channel_ownerId', async () => {
    const { adapter, mastra, channels } = await createSetup();
    const chatThread = createChatThread(adapter, 'chan-agent:t-1');

    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-1', 'hello controller'),
      mastra,
      new RequestContext(),
    );

    const threads = await getChannelThreads(mastra, 'chan-agent:t-1');
    expect(threads).toHaveLength(1);
    expect(threads[0]!.metadata).toMatchObject({
      channel_platform: 'discord',
      channel_externalThreadId: 'chan-agent:t-1',
      channel_externalChannelId: 'chan-agent',
      channel_ownerId: 'ctrl-1',
    });
  }, 30_000);

  it('reuses the same session and Mastra thread for a second message in the same chat thread', async () => {
    const { adapter, controller, mastra, channels } = await createSetup();
    const chatThread = createChatThread(adapter, 'chan-1:t-1');

    await (channels as any).processChatMessage(chatThread, createMessage('m-1', 'first'), mastra, new RequestContext());
    const session = await controller.getSession('channel:chan-1:t-1');
    expect(session).toBeDefined();
    await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'first reply' });
    const boundThreadId = session!.thread.getId();

    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-2', 'second'),
      mastra,
      new RequestContext(),
    );
    await waitFor(() => chatThread.post.mock.calls.length >= 2, { what: 'second reply' });

    // Same session instance, same bound thread, still exactly one mapped thread
    const sessionAgain = await controller.getSession('channel:chan-1:t-1');
    expect(sessionAgain).toBe(session);
    expect(sessionAgain!.thread.getId()).toBe(boundThreadId);
    const threads = await getChannelThreads(mastra, 'chan-1:t-1');
    expect(threads).toHaveLength(1);
  }, 30_000);

  it('posts the provider explanation, not just the HTTP status text, when the model call is rejected', async () => {
    // A provider 400 whose body the AI SDK cannot parse leaves only the status
    // text ("Bad Request") in the error message; the explanation is in the body.
    const llm = new LLMock({ port: 0 });
    await llm.start();
    try {
      llm.onMessage(/.*/, {
        error: { message: 'PROVIDER_REJECTED_THIS_REQUEST', type: 'invalid_request_error' },
        status: 400,
      });
      const model = createOpenAI({
        apiKey: 'aimock-test-key',
        baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
        // Reshape the error body so it no longer matches the provider's error
        // schema — the shape of the production failures this guards against.
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          const { error } = (await response.json()) as { error: { message: string } };
          return new Response(JSON.stringify({ message: error.message }), {
            status: response.status,
            statusText: response.statusText,
            headers: { 'content-type': 'application/json', 'x-request-id': 'req_provider_400' },
          });
        },
      }).chat('gpt-4o-mini');
      const { adapter, mastra, channels } = await createSetup({ model });
      const chatThread = createChatThread(adapter, 'chan-1:t-provider-400');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );

      await waitFor(() => postedText(chatThread).includes('❌ Error:'), { what: 'error posted to chat thread' });
      expect(postedText(chatThread)).toContain(
        '❌ Error: Bad Request (HTTP 400): PROVIDER_REJECTED_THIS_REQUEST (request id req_provider_400)',
      );
    } finally {
      await llm.stop();
    }
  }, 30_000);

  /**
   * A host can name a session (`resolveResourceId`) but never receives the
   * `Session` object — it is created in here. This hook is the only seam where
   * a channel-created session can be configured before it answers anything.
   */
  describe('session start hook', () => {
    it('fires once per session, with the session already bound to its mapped thread', async () => {
      const starts: Array<{ resourceId: string; boundThreadId: string }> = [];
      const { adapter, mastra, channels } = await createSetup({
        onSessionStart: ({ session, thread }) =>
          void starts.push({ resourceId: thread.resourceId, boundThreadId: session.thread.getId() }),
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-1');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'first'),
        mastra,
        new RequestContext(),
      );
      await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'first reply' });

      const threads = await getChannelThreads(mastra, 'chan-1:t-1');
      expect(starts).toEqual([{ resourceId: 'channel:chan-1:t-1', boundThreadId: threads[0]!.id }]);

      // A second message reuses the session, so it must not be reconfigured —
      // that would overwrite anything set on the thread since.
      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-2', 'second'),
        mastra,
        new RequestContext(),
      );
      await waitFor(() => chatThread.post.mock.calls.length >= 2, { what: 'second reply' });
      expect(starts).toHaveLength(1);
    }, 30_000);

    it('makes concurrent first messages wait for the hook instead of dispatching unconfigured', async () => {
      // Hold the hook open: any message that dispatches while it is pending
      // would run on an unconfigured session, which is exactly the race a
      // skip-style once-guard allows.
      let releaseHook!: () => void;
      const hookGate = new Promise<void>(resolve => (releaseHook = resolve));
      let hookCalls = 0;
      const { adapter, mastra, channels } = await createSetup({
        onSessionStart: async () => {
          hookCalls += 1;
          await hookGate;
        },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-1');

      const dispatches = Promise.all([
        (channels as any).processChatMessage(chatThread, createMessage('m-1', 'first'), mastra, new RequestContext()),
        (channels as any).processChatMessage(chatThread, createMessage('m-2', 'second'), mastra, new RequestContext()),
      ]);

      // Give a leaked dispatch every chance to happen before asserting.
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(chatThread.post).not.toHaveBeenCalled();

      releaseHook();
      await dispatches;
      // Concurrent messages on one session may supersede each other, so only
      // require that replies exist at all - the claim under test is that none
      // happened before the hook finished, asserted above.
      await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'a reply after the hook' });
      expect(hookCalls).toBe(1);
    }, 30_000);

    it('still answers the message when the hook throws', async () => {
      const { adapter, mastra, channels } = await createSetup({
        onSessionStart: () => {
          throw new Error('configuration backend down');
        },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-1');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );

      await waitFor(() => postedText(chatThread).includes('Hello from the controller!'), {
        what: 'reply posted despite the failing hook',
      });
    }, 30_000);
  });

  /**
   * `onSessionStart` cannot authorize: it runs after the session exists and its
   * errors are swallowed. `resolveSession` runs before any session is created
   * and its errors propagate, which is what makes a fail-closed shared install
   * possible.
   */
  describe('session resolver', () => {
    it('requires execute permission before invoking a custom resolver', async () => {
      const resolveSession = vi.fn();
      const { adapter, controller, mastra, channels } = await createSetup({ resolveSession });
      const provider: IFGAProvider = {
        check: vi.fn().mockResolvedValue(false),
        require: vi
          .fn()
          .mockRejectedValue(
            new FGADeniedError(
              { id: 'user-1' },
              { type: 'agent-controller', id: 'ctrl-1' },
              'agent-controller:execute',
            ),
          ),
        filterAccessible: vi.fn(),
      };
      controller.__registerMastra({ getServer: () => ({ fga: provider }) } as any);
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });
      requestContext.set('actor', { type: 'user', id: 'user-1', organizationId: 'org-1' });
      const chatThread = createChatThread(adapter, 'chan-1:t-fga-denied');

      await expect(
        (channels as any).processChatMessage(chatThread, createMessage('m-1', 'hello'), mastra, requestContext),
      ).rejects.toBeInstanceOf(FGADeniedError);

      expect(resolveSession).not.toHaveBeenCalled();
      expect(await controller.getSession('channel:chan-1:t-fga-denied')).toBeUndefined();
      expect(provider.require).toHaveBeenCalledTimes(1);
      const [user, authorization] = vi.mocked(provider.require).mock.calls[0]!;
      expect(user).toEqual({ id: 'user-1', organizationMembershipId: 'om-1' });
      expect(authorization).toMatchObject({
        resource: { type: 'agent-controller', id: 'ctrl-1' },
        permission: 'agent-controller:execute',
        context: { resourceId: 'channel:chan-1:t-fga-denied' },
      });
      expect((authorization.context as any).requestContext.get('actor')).toEqual({
        type: 'user',
        id: 'user-1',
        organizationId: 'org-1',
      });
    });

    it('creates the session in place of the default, with the inbound requestContext', async () => {
      const calls: Array<{ resourceId: string; tenant: unknown }> = [];
      const { adapter, controller, mastra, channels } = await createSetup({
        resolveSession: async ({ controller, thread, requestContext }: any) => {
          calls.push({ resourceId: thread.resourceId, tenant: requestContext?.get('tenantId') });
          return controller.createSession({
            resourceId: thread.resourceId,
            id: `tenant-acme:${thread.resourceId}`,
            ownerId: controller.id,
            requestContext,
          });
        },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-resolve');
      const requestContext = new RequestContext();
      requestContext.set('tenantId', 'acme');

      await (channels as any).processChatMessage(chatThread, createMessage('m-1', 'hello'), mastra, requestContext);
      await waitFor(() => postedText(chatThread).includes('Hello from the controller!'), {
        what: 'reply from the resolved session',
      });

      // The resolver saw the routing inputs, and the session it built (its own
      // id, not the default one) is the session that answered on the mapped
      // thread.
      expect(calls).toEqual([{ resourceId: 'channel:chan-1:t-resolve', tenant: 'acme' }]);
      const resolved = (await controller.getSession('tenant-acme:channel:chan-1:t-resolve'))!;
      expect(resolved.identity.getResourceId()).toBe('channel:chan-1:t-resolve');
      expect(await controller.getSession('channel:chan-1:t-resolve')).toBeUndefined();
      const threads = await getChannelThreads(mastra, 'chan-1:t-resolve');
      expect(resolved.thread.getId()).toBe(threads[0]!.id);
    }, 30_000);

    it('explains the mismatch when the resolved session cannot own the mapped thread', async () => {
      const { adapter, mastra, channels } = await createSetup({
        resolveSession: ({ controller, thread, requestContext }: any) =>
          controller.createSession({
            resourceId: `tenant-acme:${thread.resourceId}`,
            id: `tenant-acme:${thread.resourceId}`,
            ownerId: controller.id,
            requestContext,
          }),
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-mismatch');

      // Without the guard this surfaces as an opaque "Thread not found" thrown
      // from inside the session's ownership check.
      await expect(
        (channels as any).processChatMessage(chatThread, createMessage('m-1', 'hello'), mastra, new RequestContext()),
      ).rejects.toThrow(/resolveSession returned a session for resourceId=.*resolveResourceId/s);
    }, 30_000);

    it('fails closed: a rejecting resolver produces no session, no model call, and no output', async () => {
      const model = createTextStreamModel('should never be reached');
      const doStream = vi.spyOn(model, 'doStream' as any);
      const { adapter, controller, mastra, channels } = await createSetup({
        model,
        resolveSession: () => {
          throw new Error('not authorized for this install');
        },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-denied');

      // `handleChatMessage`, not `processChatMessage`: the error boundary that
      // decides whether anything reaches the channel lives in the caller, so
      // testing one frame lower cannot show what the sender sees.
      await (channels as any).handleChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );

      expect(await controller.getSession('channel:chan-1:t-denied')).toBeUndefined();
      expect(doStream).not.toHaveBeenCalled();
      // Silence includes the error card: posting it would echo the host's
      // authorization message into a shared channel.
      expect(chatThread.post).not.toHaveBeenCalled();
    }, 30_000);

    it('surfaces the refusal to the host as a tagged error rather than swallowing it', async () => {
      const { adapter, mastra, channels } = await createSetup({
        resolveSession: async () => {
          throw new Error('not authorized for this install');
        },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-denied-cause');

      const rejection = await (channels as any)
        .processChatMessage(chatThread, createMessage('m-1', 'hello'), mastra, new RequestContext())
        .catch((err: unknown) => err);

      expect(rejection).toBeInstanceOf(ChannelSessionRejectedError);
      expect((rejection as Error).message).toBe('not authorized for this install');
      expect((rejection as Error).cause).toBeInstanceOf(Error);
    }, 30_000);

    it('still reports genuine failures to the channel, so a broken host is not silently silent', async () => {
      const { adapter, mastra, channels } = await createSetup({
        resolveSession: ({ controller, thread, requestContext }: any) =>
          controller.createSession({
            resourceId: thread.resourceId,
            id: thread.resourceId,
            ownerId: controller.id,
            requestContext,
          }),
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-broken');
      // A failure from anywhere other than the resolver keeps the old
      // behavior: the sender is told, instead of waiting on a bot that quietly
      // gave up.
      vi.spyOn(channels as any, 'dispatchInboundMessage').mockRejectedValue(new Error('engine exploded'));

      await (channels as any).handleChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );

      expect(chatThread.post).toHaveBeenCalledWith('❌ Error: engine exploded');
    }, 30_000);

    it('reports a stream-setup failure to the channel instead of treating the message as sent', async () => {
      // Stream setup (instructions, workspace, tools, model resolution) runs
      // before the run span opens and before the user message is persisted.
      // A throw there must reach the sender: with a fire-and-forget signal the
      // rejection lands after the next tick and the message silently vanishes.
      const { adapter, mastra, channels } = await createSetup({
        instructions: async () => {
          await new Promise(resolve => setTimeout(resolve, 20));
          throw new Error('workspace exploded');
        },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-setup-broken');

      await (channels as any).handleChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );

      expect(chatThread.post).toHaveBeenCalledWith('❌ Error: workspace exploded');
    }, 30_000);

    it('runs on approval continuations with the action requestContext, so routing can be revalidated', async () => {
      const seen: Array<unknown> = [];
      const { adapter, mastra, channels } = await createSetup({
        resolveSession: ({ controller, thread, requestContext }: any) => {
          seen.push(requestContext?.get('actor'));
          return controller.createSession({
            resourceId: thread.resourceId,
            id: thread.resourceId,
            ownerId: controller.id,
            requestContext,
          });
        },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-recheck');

      const messageContext = new RequestContext();
      messageContext.set('actor', 'author');
      await (channels as any).processChatMessage(chatThread, createMessage('m-1', 'hello'), mastra, messageContext);
      await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'reply' });

      const threads = await getChannelThreads(mastra, 'chan-1:t-recheck');
      const actionContext = new RequestContext();
      actionContext.set('actor', 'approver');
      await (channels as any).dispatchApproval({
        runId: 'run-gone',
        toolCallId: 'no-such-tool-call',
        requestContext: actionContext,
        memory: { thread: threads[0]!.id, resource: threads[0]!.resourceId },
      });

      // Previously the approval path resolved the session with no context at
      // all, so a host could only ever check the message that opened the
      // session.
      expect(seen).toEqual(['author', 'approver']);
    }, 30_000);
  });

  /**
   * An armed gate is in-memory, so every approval recovered after a restart is
   * stale. Core still refuses to run the tool; the hook is the only signal a
   * durable host gets that a user clicked on an attempt it must now settle.
   */
  describe('stale tool approval hook', () => {
    it('reports the stale action instead of dropping it, without executing the tool', async () => {
      const stale: any[] = [];
      const { adapter, controller, mastra, channels } = await createSetup({
        onStaleToolApproval: (ctx: any) => void stale.push(ctx),
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-stale-hook');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );
      await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'reply' });
      const session = (await controller.getSession('channel:chan-1:t-stale-hook'))!;
      const respondSpy = vi.spyOn(session, 'respondToToolApproval');
      const threads = await getChannelThreads(mastra, 'chan-1:t-stale-hook');
      const memory = { thread: threads[0]!.id, resource: threads[0]!.resourceId };

      await (channels as any).dispatchApproval({
        runId: 'run-gone',
        toolCallId: 'tool-call-gone',
        requestContext: new RequestContext(),
        memory,
      });
      await (channels as any).dispatchDecline({
        runId: 'run-gone',
        toolCallId: 'tool-call-gone',
        requestContext: new RequestContext(),
        memory,
      });

      expect(stale.map(ctx => ctx.decision)).toEqual(['approve', 'decline']);
      // The action's own runId, which is what a durable host settles against.
      // The session's current run is reported separately and is not it.
      expect(stale[0]).toMatchObject({ toolCallId: 'tool-call-gone', runId: 'run-gone', memory });
      expect(stale[0].currentRunId).not.toBe('run-gone');
      expect(stale[0].session).toBe(session);
      // Core still never resumes the engine for a stale action.
      expect(respondSpy).not.toHaveBeenCalled();
    }, 30_000);

    it.each<[string, ((ctx: any) => any) | undefined]>([
      ['the default session', undefined],
      [
        'a resolveSession host',
        ({ controller, thread, requestContext }: any) =>
          controller.createSession({
            resourceId: thread.resourceId,
            id: thread.resourceId,
            threadId: thread.id,
            requestContext,
          }),
      ],
    ])(
      'does not switch a shared session away from a live run for a click from another thread (%s)',
      async (_, resolveSession) => {
        const stale: any[] = [];
        const storage = new InMemoryStore();
        const { adapter, controller, mastra, channels } = await createSetup({
          storage,
          model: createApprovalFlowModel(),
          tools: { deployTool: createDeployTool().tool },
          onStaleToolApproval: (ctx: any) => void stale.push(ctx),
          resolveSession,
        });
        const chatThread = createChatThread(adapter, 'chan-1:t-shared');

        await (channels as any).processChatMessage(
          chatThread,
          createMessage('m-1', 'deploy'),
          mastra,
          new RequestContext(),
        );
        const session = (await controller.getSession('channel:chan-1:t-shared'))!;
        await waitFor(() => session.approval.isArmed(), { what: 'approval gate armed' });
        const liveThreadId = session.thread.getId();
        const resourceId = session.identity.getResourceId();

        // A second thread owned by the same session, e.g. an older card in another thread.
        const memoryStore = await storage.getStore('memory');
        await memoryStore!.saveThread({
          thread: {
            id: 'other-thread',
            resourceId,
            title: 'other',
            createdAt: new Date(),
            updatedAt: new Date(),
            metadata: {},
          },
        });
        const switchSpy = vi.spyOn(session.thread, 'switch');

        await (channels as any).dispatchApproval({
          runId: 'run-old',
          toolCallId: session.approval.getToolCallIds()[0]!,
          requestContext: new RequestContext(),
          memory: { thread: 'other-thread', resource: resourceId },
        });

        expect(switchSpy).not.toHaveBeenCalled();
        expect(session.thread.getId()).toBe(liveThreadId);
        expect(session.approval.isArmed()).toBe(true);
        expect(stale).toHaveLength(1);
      },
      30_000,
    );

    it('does not switch a session registered after the lookup to the clicked thread', async () => {
      const stale: any[] = [];
      const storage = new InMemoryStore();
      const { adapter, controller, mastra, channels } = await createSetup({
        storage,
        model: createApprovalFlowModel(),
        tools: { deployTool: createDeployTool().tool },
        onStaleToolApproval: (ctx: any) => void stale.push(ctx),
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-race');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'deploy'),
        mastra,
        new RequestContext(),
      );
      const session = (await controller.getSession('channel:chan-1:t-race'))!;
      await waitFor(() => session.approval.isArmed(), { what: 'approval gate armed' });
      const liveThreadId = session.thread.getId();
      const resourceId = session.identity.getResourceId();

      const memoryStore = await storage.getStore('memory');
      await memoryStore!.saveThread({
        thread: {
          id: 'other-thread',
          resourceId,
          title: 'other',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {},
        },
      });
      const switchSpy = vi.spyOn(session.thread, 'switch');
      // The session shows up only after the lookup, so the click takes the createSession fallback.
      vi.spyOn(controller, 'getSession').mockResolvedValueOnce(undefined);

      await (channels as any).dispatchApproval({
        runId: 'run-old',
        toolCallId: session.approval.getToolCallIds()[0]!,
        requestContext: new RequestContext(),
        memory: { thread: 'other-thread', resource: resourceId },
      });

      expect(switchSpy).not.toHaveBeenCalled();
      expect(session.thread.getId()).toBe(liveThreadId);
      expect(session.approval.isArmed()).toBe(true);
      expect(stale).toHaveLength(1);
    }, 30_000);

    it('refuses an approval from a principal that can read but not execute, leaving the gate armed', async () => {
      const { adapter, controller, mastra, channels } = await createSetup({
        model: createApprovalFlowModel(),
        tools: { deployTool: createDeployTool().tool },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-read-only');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'deploy'),
        mastra,
        new RequestContext(),
      );
      const session = (await controller.getSession('channel:chan-1:t-read-only'))!;
      await waitFor(() => session.approval.isArmed(), { what: 'approval gate armed' });
      const respondSpy = vi.spyOn(session, 'respondToToolApproval');

      // Allows READ (and everything else) but denies EXECUTE.
      const provider: IFGAProvider = {
        check: vi.fn(async (_user: any, { permission }: any) => permission !== 'agent-controller:execute'),
        require: vi.fn(async (_user: any, { permission }: any) => {
          if (permission === 'agent-controller:execute') {
            throw new FGADeniedError({ id: 'user-1' }, { type: 'agent-controller', id: 'ctrl-1' }, permission);
          }
        }),
        filterAccessible: vi.fn(async (_user: any, resources: any) => resources),
      };
      controller.__registerMastra({ getServer: () => ({ fga: provider }) } as any);
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-1', organizationMembershipId: 'om-1' });

      await expect(
        (channels as any).dispatchApproval({
          runId: 'run-live',
          toolCallId: session.approval.getToolCallIds()[0]!,
          requestContext,
          memory: { thread: session.thread.getId()!, resource: session.identity.getResourceId() },
        }),
      ).rejects.toBeInstanceOf(FGADeniedError);

      expect(vi.mocked(provider.require).mock.calls.map(([, auth]: any) => auth.permission)).toContain(
        'agent-controller:execute',
      );
      expect(respondSpy).not.toHaveBeenCalled();
      expect(session.approval.isArmed()).toBe(true);
    }, 30_000);

    it('does not fire when the gate matches the action', async () => {
      const stale: any[] = [];
      const { adapter, controller, mastra, channels } = await createSetup({
        model: createApprovalFlowModel(),
        tools: { deployTool: createDeployTool().tool },
        onStaleToolApproval: (ctx: any) => void stale.push(ctx),
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-live-hook');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'deploy'),
        mastra,
        new RequestContext(),
      );
      const session = (await controller.getSession('channel:chan-1:t-live-hook'))!;
      await waitFor(() => session.approval.isArmed(), { what: 'approval gate armed' });
      const toolCallId = session.approval.getToolCallIds()[0]!;

      await simulateAction(channels, adapter, 'chan-1:t-live-hook', `tool_approve:${toolCallId}`);
      await waitFor(() => !session.approval.isArmed(), { what: 'gate resolved' });
      expect(stale).toEqual([]);
    }, 30_000);
  });

  it('produces distinct sessions for distinct chat threads', async () => {
    const { adapter, controller, mastra, channels } = await createSetup();
    const threadA = createChatThread(adapter, 'chan-1:t-a');
    const threadB = createChatThread(adapter, 'chan-1:t-b');

    await (channels as any).processChatMessage(threadA, createMessage('m-a', 'hello a'), mastra, new RequestContext());
    await (channels as any).processChatMessage(threadB, createMessage('m-b', 'hello b'), mastra, new RequestContext());

    const sessionA = await controller.getSession('channel:chan-1:t-a');
    const sessionB = await controller.getSession('channel:chan-1:t-b');
    expect(sessionA).toBeDefined();
    expect(sessionB).toBeDefined();
    expect(sessionA).not.toBe(sessionB);
    expect(sessionA!.thread.getId()).not.toBe(sessionB!.thread.getId());
  }, 30_000);

  it('keeps channel thread metadata intact after a full message roundtrip', async () => {
    const { adapter, mastra, channels } = await createSetup();
    const chatThread = createChatThread(adapter, 'chan-1:t-meta');

    await (channels as any).processChatMessage(chatThread, createMessage('m-1', 'hello'), mastra, new RequestContext());
    await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'reply' });

    // Re-read after the session's own thread saves during the run
    const threads = await getChannelThreads(mastra, 'chan-1:t-meta');
    expect(threads).toHaveLength(1);
    expect(threads[0]!.metadata).toMatchObject({
      channel_platform: 'discord',
      channel_externalThreadId: 'chan-1:t-meta',
      channel_externalChannelId: 'chan-1',
    });
  }, 30_000);

  it('stamps channel providerOptions onto the persisted user message (content.providerMetadata)', async () => {
    const agentMemory = new MockMemory();
    const { adapter, controller, mastra, channels } = await createSetup({ agentMemory });
    const chatThread = createChatThread(adapter, 'chan-1:t-po');

    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-po', 'hello metadata'),
      mastra,
      new RequestContext(),
    );
    await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'reply' });

    const session = await controller.getSession('channel:chan-1:t-po');
    const threadId = session!.thread.getId()!;
    // Signals persist through the mode agent's memory (not the controller
    // storage), and land asynchronously — poll until the user signal row shows.
    const memoryStore = await (agentMemory as any).storage.getStore('memory');
    let userMessage: any;
    await waitFor(
      () => {
        void memoryStore!.listMessages({ threadId, perPage: 50 }).then(({ messages }: any) => {
          userMessage = messages.find((m: any) => m.role === 'user' || (m.role === 'signal' && m.type === 'user'));
        });
        return userMessage !== undefined;
      },
      { what: 'persisted user message' },
    );
    // Same stamping contract as the base agent path: platform facts live under
    // `content.providerMetadata.mastra.channels.<platform>` so UI/query callers
    // can read author/channel info off the stored message.
    expect(userMessage.content.providerMetadata).toMatchObject({
      mastra: {
        channels: {
          discord: {
            messageId: 'm-po',
            author: { userId: 'user-1', userName: 'caleb', fullName: 'Caleb Barnes' },
          },
        },
      },
    });
  }, 30_000);

  it('binds a pre-existing channel thread whose resourceId differs from the derived default', async () => {
    const { adapter, controller, mastra, channels } = await createSetup();

    // Thread created before this feature (or with a custom resolveResourceId)
    const memoryStore = await mastra.getStorage()!.getStore('memory');
    await memoryStore!.saveThread({
      thread: {
        id: 'pre-existing-thread',
        title: 'discord conversation',
        resourceId: 'custom-owner',
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: {
          channel_platform: 'discord',
          channel_externalThreadId: 'chan-1:t-pre',
          channel_externalChannelId: 'chan-1',
        },
      },
    });

    const chatThread = createChatThread(adapter, 'chan-1:t-pre');
    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-1', 'hello again'),
      mastra,
      new RequestContext(),
    );

    // Session keyed off the thread's own resourceId — no ownership throw
    const session = await controller.getSession('custom-owner');
    expect(session).toBeDefined();
    expect(session!.thread.getId()).toBe('pre-existing-thread');
    await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'reply on pre-existing thread' });
  }, 30_000);

  it('exposes webhook routes under /api/agent-controllers/{id}', async () => {
    const { channels } = await createSetup();
    const routes = channels.getWebhookRoutes();
    expect(routes).toHaveLength(1);
    expect(routes[0]!.path).toBe('/api/agent-controllers/ctrl-1/channels/discord/webhook');
    expect(routes[0]!.method).toBe('POST');
  }, 30_000);

  describe('instance-based channel resolution', () => {
    it('attaches the controller channels onto the backing agent instance (not the request context)', async () => {
      const { agent, controller, channels } = await createSetup();

      // The controller propagates its AgentControllerChannels onto the backing
      // agent via Agent.setChannels — the instance carries the channels, with
      // no per-run channels key on the request context involved.
      expect(agent.getChannels()).toBe(channels);
      expect(agent.getChannels()).toBe(controller.getChannels());
    }, 30_000);

    it('resolves the ChatChannelOutputProcessor from the backing agent instance', async () => {
      const { agent } = await createSetup();

      // Because the channels live on the instance, the agent's own channels
      // yield the render output processor with no request context in play.
      const processors = agent.getChannels()!.getOutputProcessors([]);
      expect(processors.map(p => (p as any).id)).toContain('chat-channel-render');
    }, 30_000);
  });

  describe('approvals through sessions', () => {
    it('parks at the approval gate, posts a card, and the approve action drives the engine continuation', async () => {
      const { tool, executeSpy } = createDeployTool();
      const { adapter, controller, mastra, channels } = await createSetup({
        model: createApprovalFlowModel(),
        tools: { deployTool: tool },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-appr');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'please deploy'),
        mastra,
        new RequestContext(),
      );

      const session = (await controller.getSession('channel:chan-1:t-appr'))!;
      await waitFor(() => session.approval.isArmed(), { what: 'approval gate armed' });
      // Approval card was posted to the platform while the run stays parked
      await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'approval card posted' });
      expect(executeSpy).not.toHaveBeenCalled();

      const toolCallId = session.approval.getToolCallIds()[0]!;
      await simulateAction(channels, adapter, 'chan-1:t-appr', `tool_approve:${toolCallId}`);

      // The engine (parked at the gate) drives the resume: tool executes,
      // the continuation renders back to the platform.
      await waitFor(() => executeSpy.mock.calls.length >= 1, { what: 'tool executed after approval' });
      await waitFor(() => allPostedText(adapter, chatThread).includes('Deployed successfully.'), {
        what: 'post-approval continuation rendered',
      });
      expect(session.approval.isArmed()).toBe(false);
      // Card edited to its approved state
      expect(adapter.editMessage).toHaveBeenCalled();
    }, 30_000);

    it.each([
      { policy: 'allow' as const, executes: true },
      { policy: 'deny' as const, executes: false },
    ])(
      'posts no approval card for $policy-policy tools the session resolves itself',
      async ({ policy, executes }) => {
        const { tool, executeSpy } = createDeployTool();
        // Rules belong to the session's bound thread, so set them once the channel
        // has bound its thread: the documented seam for configuring channel sessions.
        const { adapter, controller, mastra, channels } = await createSetup({
          model: createApprovalFlowModel(),
          tools: { deployTool: tool },
          onSessionStart: ({ session }) => session.permissions.setForTool({ toolName: 'deployTool', policy }),
        });
        const threadId = `chan-1:t-${policy}`;
        const chatThread = createChatThread(adapter, threadId);

        await (channels as any).processChatMessage(
          chatThread,
          createMessage('m-1', 'please deploy'),
          mastra,
          new RequestContext(),
        );

        await waitFor(() => allPostedText(adapter, chatThread).includes('Deployed successfully.'), {
          what: 'continuation rendered',
        });
        const session = (await controller.getSession(`channel:${threadId}`))!;
        expect(session.permissions.getRules().tools.deployTool).toBe(policy);
        expect(session.approval.isArmed()).toBe(false);
        expect(executeSpy).toHaveBeenCalledTimes(executes ? 1 : 0);
        // Cards are posted then edited in place, so check both paths.
        expect(allPostedText(adapter, chatThread) + JSON.stringify(adapter.editMessage.mock.calls)).not.toContain(
          'tool_approve:',
        );
      },
      30_000,
    );

    it('resolves the gate as a decline without executing the tool', async () => {
      const { tool, executeSpy } = createDeployTool();
      const { adapter, controller, mastra, channels } = await createSetup({
        model: createApprovalFlowModel({ finalText: 'Understood, not deploying.' }),
        tools: { deployTool: tool },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-deny');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'please deploy'),
        mastra,
        new RequestContext(),
      );

      const session = (await controller.getSession('channel:chan-1:t-deny'))!;
      await waitFor(() => session.approval.isArmed(), { what: 'approval gate armed' });

      const toolCallId = session.approval.getToolCallIds()[0]!;
      await simulateAction(channels, adapter, 'chan-1:t-deny', `tool_deny:${toolCallId}`);

      await waitFor(() => !session.approval.isArmed(), { what: 'gate resolved as decline' });
      // The declined run continues (agent acknowledges) without running the tool
      await waitFor(() => allPostedText(adapter, chatThread).includes('Understood, not deploying.'), {
        what: 'post-decline continuation rendered',
      });
      expect(executeSpy).not.toHaveBeenCalled();
    }, 30_000);

    it('treats an approval with no matching parked gate as stale without throwing', async () => {
      const { adapter, controller, mastra, channels } = await createSetup();
      const chatThread = createChatThread(adapter, 'chan-1:t-stale');

      // Full roundtrip completes — nothing is armed afterwards
      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );
      await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'reply' });
      const session = (await controller.getSession('channel:chan-1:t-stale'))!;
      expect(session.approval.isArmed()).toBe(false);

      const threads = await getChannelThreads(mastra, 'chan-1:t-stale');
      const respondSpy = vi.spyOn(session, 'respondToToolApproval');

      // Stale approve and decline actions resolve silently: no throw, gate untouched
      await expect(
        (channels as any).dispatchApproval({
          runId: 'run-gone',
          toolCallId: 'no-such-tool-call',
          requestContext: new RequestContext(),
          memory: { thread: threads[0]!.id, resource: threads[0]!.resourceId },
        }),
      ).resolves.toBeUndefined();
      await expect(
        (channels as any).dispatchDecline({
          runId: 'run-gone',
          toolCallId: 'no-such-tool-call',
          requestContext: new RequestContext(),
          memory: { thread: threads[0]!.id, resource: threads[0]!.resourceId },
        }),
      ).resolves.toBeUndefined();
      expect(respondSpy).not.toHaveBeenCalled();
    }, 30_000);

    it('auto-declines a pending approval when a new message arrives (session semantics)', async () => {
      const { tool, executeSpy } = createDeployTool();
      const { adapter, controller, mastra, channels } = await createSetup({
        model: createApprovalFlowModel({ finalText: 'Okay, moving on.' }),
        tools: { deployTool: tool },
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-interrupt');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'please deploy'),
        mastra,
        new RequestContext(),
      );

      const session = (await controller.getSession('channel:chan-1:t-interrupt'))!;
      await waitFor(() => session.approval.isArmed(), { what: 'approval gate armed' });

      // New inbound message while the approval is pending
      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-2', 'actually, never mind'),
        mastra,
        new RequestContext(),
      );

      await waitFor(() => !session.approval.isArmed(), { what: 'pending approval auto-declined' });
      await waitFor(() => allPostedText(adapter, chatThread).includes('Okay, moving on.'), {
        what: 'response after interrupt',
      });
      expect(executeSpy).not.toHaveBeenCalled();
    }, 30_000);

    it('auto-executes tools on buttonless adapters without touching session state', async () => {
      const { tool, executeSpy } = createDeployTool();
      const { adapter, controller, mastra, channels } = await createSetup({
        model: createApprovalFlowModel({ finalText: 'Deployed without asking.' }),
        tools: { deployTool: tool },
        toolDisplay: 'text',
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-yolo');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'please deploy'),
        mastra,
        new RequestContext(),
      );

      // The run never parks: the tool executes and the final text renders
      await waitFor(() => executeSpy.mock.calls.length >= 1, { what: 'tool auto-executed' });
      await waitFor(() => allPostedText(adapter, chatThread).includes('Deployed without asking.'), {
        what: 'final text rendered',
      });

      const session = (await controller.getSession('channel:chan-1:t-yolo'))!;
      // The auto-approve marker lives on the channels instance, not in
      // user-owned session state (which is schema-validated).
      expect((session.state.get() as Record<string, unknown>).yolo).toBeUndefined();
      expect(channels.__isAutoApproveResource('channel:chan-1:t-yolo')).toBe(true);
      expect(session.approval.isArmed()).toBe(false);
    }, 30_000);

    it('auto-executes tools on buttonless adapters when the controller has a strict stateSchema', async () => {
      // Regression: the flag must not route through schema-validated session
      // state — a strict schema would reject an injected key (failing every
      // inbound message) and a non-strict one would silently strip it
      // (parking the run forever at an approval nobody can answer).
      const { tool, executeSpy } = createDeployTool();
      const { adapter, mastra, channels } = await createSetup({
        model: createApprovalFlowModel({ finalText: 'Deployed with schema.' }),
        tools: { deployTool: tool },
        toolDisplay: 'text',
        stateSchema: z.strictObject({ counter: z.number().default(0) }),
      });
      const chatThread = createChatThread(adapter, 'chan-1:t-schema');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'please deploy'),
        mastra,
        new RequestContext(),
      );

      await waitFor(() => executeSpy.mock.calls.length >= 1, { what: 'tool auto-executed (strict schema)' });
      await waitFor(() => allPostedText(adapter, chatThread).includes('Deployed with schema.'), {
        what: 'final text rendered (strict schema)',
      });
    }, 30_000);
  });

  describe('resolving Mastra from the bound controller', () => {
    it('builds an outbound render context for a channel-backed thread', async () => {
      // `AgentControllerChannels.__setAgent` is a deliberate no-op, so the base
      // class's agent-based Mastra lookup resolves to undefined here. The
      // controller-based override is what keeps the outbound path working:
      // without it this returns null and the output processor silently stops
      // rendering into the channel.
      const { adapter, mastra, channels } = await createSetup({});
      const chatThread = createChatThread(adapter, 'discord:t-render');

      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );

      const memoryStore = await mastra.getStorage()!.getStore('memory');
      const { threads } = await memoryStore!.listThreads({
        filter: { metadata: { channel_externalThreadId: 'discord:t-render' } },
        perPage: 1,
      });
      const mapped = threads[0];
      expect(mapped, 'inbound dispatch mapped the chat thread to a Mastra thread').toBeDefined();

      const renderContext = await channels.buildRenderContextForThread(mapped!.id);
      expect(renderContext).not.toBeNull();
    }, 30_000);

    it('rebuilds the thread around its last sender, so a reply streams the way an inbound one would', async () => {
      const { adapter, mastra, channels } = await createSetup({});
      const chatThread = createChatThread(adapter, 'discord:t-sender');
      const message = { ...createMessage('m-1', 'hello'), raw: { team_id: 'T1', text: 'not kept' } };
      await (channels as any).processChatMessage(chatThread, message, mastra, new RequestContext());
      const memoryStore = await mastra.getStorage()!.getStore('memory');
      const { threads } = await memoryStore!.listThreads({
        filter: { metadata: { channel_externalThreadId: 'discord:t-sender' } },
        perPage: 1,
      });
      expect(threads[0]!.metadata?.channel_lastSender).toEqual({
        author: { userId: 'user-1', userName: 'caleb', fullName: 'Caleb Barnes' },
        raw: { team_id: 'T1' },
      });

      // A run that didn't start from a message: the thread comes from metadata alone.
      adapter.stream = vi.fn(async (_threadId: string, stream: AsyncIterable<string>) => {
        for await (const _ of stream);
        return { id: 'streamed-1', threadId: 'discord:t-sender', raw: {} };
      });
      const render = await channels.buildRenderContextForThread(threads[0]!.id);
      await render!.chatThread.post(
        (async function* () {
          yield 'hi';
        })(),
      );

      expect(adapter.stream).toHaveBeenCalledWith(
        'discord:t-sender',
        expect.anything(),
        expect.objectContaining({ recipientUserId: 'user-1', recipientTeamId: 'T1' }),
      );
    }, 30_000);

    for (const isDM of [true, false]) {
      it(`gives a run that did not start from a message the same system prompt as one that did (${isDM ? 'DM' : 'thread'})`, async () => {
        const systemPrompts: string[] = [];
        const model = new MockLanguageModelV2({
          doStream: async ({ prompt }) => {
            systemPrompts.push(
              prompt
                .filter(m => m.role === 'system')
                .map(m => m.content)
                .join('\n'),
            );
            return createTextStreamModel('hi').doStream({ prompt } as any);
          },
        });
        const { adapter, mastra, channels } = await createSetup({ model });
        const chatThread = createChatThread(adapter, 'discord:t-same', { isDM });
        await (channels as any).processChatMessage(
          chatThread,
          createMessage('m-1', 'hello'),
          mastra,
          new RequestContext(),
        );
        await waitFor(() => systemPrompts.length > 0, { what: 'the inbound run' });
        // Everything after the agent's own instructions comes from the channel processor.
        const inbound = systemPrompts[0]!.replace('You are a test agent.\n', '');
        expect(inbound.startsWith('This conversation is connected to a discord')).toBe(true);

        const memoryStore = await mastra.getStorage()!.getStore('memory');
        const { threads } = await memoryStore!.listThreads({
          filter: { metadata: { channel_externalThreadId: 'discord:t-same' } },
          perPage: 1,
        });
        // A schedule, a Studio prompt or a signal: the memory thread, but no `channel`.
        const requestContext = new RequestContext();
        requestContext.set('MastraMemory', { thread: { id: threads[0]!.id } });
        const messageList = new MessageList({});
        const processor = channels.getInputProcessors().find(p => p.id === 'chat-channel-context')!;
        await processor.processInputStep!({ messageList, requestContext, state: {}, tools: {} } as any);
        const linked = messageList
          .getSystemMessages('chat-channel-context')
          .map(m => m.content)
          .join('\n');

        expect(linked).toBe(inbound);
      }, 30_000);
    }
  });

  describe('reaction tools on a run with no inbound message', () => {
    // A schedule, a Studio prompt or a woken run in a channel-backed thread has
    // no `channel` on request context. The reaction tools must still find the
    // chat thread through the run's memory thread, like the output processor.
    async function mappedThread() {
      const { adapter, mastra, channels } = await createSetup({});
      const chatThread = createChatThread(adapter, 'discord:t-react');
      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );
      const memoryStore = await mastra.getStorage()!.getStore('memory');
      const { threads } = await memoryStore!.listThreads({
        filter: { metadata: { channel_externalThreadId: 'discord:t-react' } },
        perPage: 1,
      });
      expect(threads[0], 'inbound dispatch mapped the chat thread to a Mastra thread').toBeDefined();
      adapter.addReaction.mockClear();
      const tools = channels.getTools() as Record<
        string,
        { execute: (input: unknown, ctx: unknown) => Promise<unknown> }
      >;
      return { adapter, tools, threadId: threads[0]!.id };
    }

    it('reacts through the agent thread id', async () => {
      const { adapter, tools, threadId } = await mappedThread();

      await tools.add_reaction!.execute(
        { messageId: 'm-1', emoji: 'eyes' },
        { requestContext: new RequestContext(), agent: { threadId } },
      );
      await tools.remove_reaction!.execute(
        { messageId: 'm-1', emoji: 'eyes' },
        { requestContext: new RequestContext(), agent: { threadId } },
      );

      expect(adapter.addReaction).toHaveBeenCalledWith('discord:t-react', 'm-1', 'eyes');
      expect(adapter.removeReaction).toHaveBeenCalledWith('discord:t-react', 'm-1', 'eyes');
    }, 30_000);

    it('reacts through the memory thread on request context', async () => {
      const { adapter, tools, threadId } = await mappedThread();
      const requestContext = new RequestContext();
      requestContext.set('MastraMemory', { thread: { id: threadId } });

      await tools.add_reaction!.execute({ messageId: 'm-1', emoji: 'eyes' }, { requestContext });

      expect(adapter.addReaction).toHaveBeenCalledWith('discord:t-react', 'm-1', 'eyes');
    }, 30_000);

    it('reacts from an agent run that a prompt outside the channel started', async () => {
      // Inbound runs answer with text; the later prompt answers with a reaction.
      let react = false;
      let call = 0;
      const model = new MockLanguageModelV2({
        doStream: async options => {
          call += 1;
          const reacting = react && !options.prompt.some(m => m.role === 'tool');
          if (!reacting) return createTextStreamModel('ok').doStream(options);
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: `id-${call}`, modelId: 'mock-model-id', timestamp: new Date(0) },
              {
                type: 'tool-call',
                toolCallId: 'react-1',
                toolName: 'add_reaction',
                input: '{"messageId":"m-1","emoji":"eyes"}',
                providerExecuted: false,
              },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]),
          };
        },
      });
      // Like a host that mounts `channels.getTools()` on its agent.
      let channelTools: Record<string, unknown> = {};
      const { adapter, controller, mastra, channels } = await createSetup({
        model,
        tools: (() => channelTools) as any,
      });
      channelTools = channels.getTools();
      const chatThread = createChatThread(adapter, 'discord:t-react-run');
      await (channels as any).processChatMessage(
        chatThread,
        createMessage('m-1', 'hello'),
        mastra,
        new RequestContext(),
      );
      await waitFor(() => postedText(chatThread).includes('ok'), { what: 'the inbound reply' });
      expect(adapter.addReaction).not.toHaveBeenCalled();

      // A Studio or API prompt on the same session: no inbound message, no `channel`.
      react = true;
      const session = (await controller.getSession('channel:discord:t-react-run'))!;
      await session.permissions.setForTool({ toolName: 'add_reaction', policy: 'allow' });
      await session.sendMessage({ content: 'react to the last message' });

      await waitFor(() => adapter.addReaction.mock.calls.length > 0, { what: 'the reaction from the agent run' });
      expect(adapter.addReaction).toHaveBeenCalledWith('discord:t-react-run', 'm-1', 'eyes');
    }, 30_000);

    it('still fails clearly when the thread is not in a channel', async () => {
      const { adapter, tools } = await mappedThread();

      await expect(
        tools.add_reaction!.execute(
          { messageId: 'm-1', emoji: 'eyes' },
          { requestContext: new RequestContext(), agent: { threadId: 'no-such-thread' } },
        ),
      ).rejects.toThrow('No channel context');
      expect(adapter.addReaction).not.toHaveBeenCalled();
    }, 30_000);
  });
});

describe('AgentControllerChannels thread history', () => {
  const BASE_TIME = Date.UTC(2026, 8, 29, 11, 0, 0);

  function historyMessage(i: number) {
    return {
      id: `h${i}`,
      text: `earlier ${i}`,
      formatted: undefined,
      attachments: [],
      author: { userId: `user-${i}`, userName: `u${i}`, fullName: `User ${i}`, isBot: false },
      metadata: { dateSent: new Date(BASE_TIME + i * 1000), edited: false },
    } as any;
  }

  /** A non-DM, not-yet-subscribed thread with `history` (oldest first) behind it. */
  function createMentionThread(adapter: any, threadId: string, history: any[]) {
    return {
      ...createChatThread(adapter, threadId, { isDM: false }),
      isSubscribed: vi.fn().mockResolvedValue(false),
      messages: {
        async *[Symbol.asyncIterator]() {
          for (let i = history.length - 1; i >= 0; i--) yield history[i];
        },
      },
    } as any;
  }

  it('names a new Slack session from its earlier thread context and emits the title for the sidebar', async () => {
    const prompts: string[] = [];
    const titleModel = new MockLanguageModelV2({
      doGenerate: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          content: [{ type: 'text', text: 'Fix checkout timeouts' }],
        };
      },
    });
    const storage = new InMemoryStore();
    const agentMemory = new MockMemory({ storage, options: { generateTitle: { model: titleModel } } });
    const events: AgentControllerEvent[] = [];
    const { adapter, controller, mastra, channels } = await createSetup({
      storage,
      agentMemory,
      platform: 'slack',
      onSessionStart: ({ session }) => {
        session.subscribe((event: AgentControllerEvent) => events.push(event));
      },
    });
    const chatThread = createMentionThread(adapter, 'C123:456', [
      { ...historyMessage(0), text: 'Checkout is timing out after the payments deployment' },
    ]);
    await channels['processChatMessage'](
      chatThread,
      createMessage('m-trigger', '@TestBot please investigate'),
      mastra,
      new RequestContext(),
    );
    const session = await controller.getSession('channel:C123:456');
    const threadId = session!.thread.getId()!;
    await vi.waitFor(async () =>
      expect((await agentMemory.getThreadById({ threadId }))?.title).toBe('Fix checkout timeouts'),
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Checkout is timing out after the payments deployment');
    expect(prompts[0]).toContain('please investigate');
    expect(events).toContainEqual({ type: 'thread_title_updated', threadId, title: 'Fix checkout timeouts' });

    await waitFor(() => !session!.run.isRunning(), { what: 'first turn to finish' });
    await channels['processChatMessage'](
      chatThread,
      createMessage('m-followup', 'Any updates?'),
      mastra,
      new RequestContext(),
    );
    await waitFor(() => !session!.run.isRunning(), { what: 'follow-up to finish' });
    expect(prompts).toHaveLength(1);
  });

  it('writes history rows to the session thread before dispatching the trigger', async () => {
    const agentMemory = new MockMemory();
    const { adapter, controller, mastra, channels } = await createSetup({ agentMemory });
    const history = [historyMessage(0), historyMessage(1), historyMessage(2)];
    const chatThread = createMentionThread(adapter, 'chan-1:t-history', history);

    const events: string[] = [];
    const saveMessages = vi.spyOn(agentMemory, 'saveMessages');
    saveMessages.mockImplementation(async function (this: any, ...args: any[]) {
      events.push(`save:${args[0].messages.length}`);
      return (MockMemory.prototype.saveMessages as any).apply(this, args);
    });
    const sends: any[] = [];
    const originalGetSession = (channels as any).getSessionForThread.bind(channels);
    vi.spyOn(channels as any, 'getSessionForThread').mockImplementation(async (...args: any[]) => {
      const session = await originalGetSession(...args);
      if (!vi.isMockFunction(session.sendSignal)) {
        const original = session.sendSignal.bind(session);
        vi.spyOn(session, 'sendSignal').mockImplementation((input: any, options: any) => {
          events.push('send');
          const result = original(input, options);
          sends.push({ input, options, result });
          return result;
        });
      }
      return session;
    });

    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-trigger', '@TestBot hello'),
      mastra,
      new RequestContext(),
    );
    await waitFor(() => chatThread.post.mock.calls.length >= 1, { what: 'reply' });

    // One batch write of the three history rows lands before the single trigger send,
    // and the trigger wakes the session instead of attaching to an existing run.
    expect(events.slice(0, 2)).toEqual(['save:3', 'send']);
    expect(sends).toHaveLength(1);
    expect(sends[0].options).toMatchObject({ requireDelivery: true, untilIdle: true });
    expect(JSON.stringify(sends[0].input.contents)).not.toContain('[Thread context');
    await expect(sends[0].result.accepted).resolves.toMatchObject({ action: 'wake' });

    const session = await controller.getSession('channel:chan-1:t-history');
    const threadId = session!.thread.getId()!;
    const memoryStore = await (agentMemory as any).storage.getStore('memory');
    const { messages } = await memoryStore!.listMessages({ threadId, perPage: 50 });
    const rows = messages
      .filter((m: any) => m.id.startsWith('thread-history:'))
      .sort((a: any, b: any) => +new Date(a.createdAt) - +new Date(b.createdAt));
    expect(rows.map((m: any) => m.id)).toEqual([
      `thread-history:${threadId}:h0`,
      `thread-history:${threadId}:h1`,
      `thread-history:${threadId}:h2`,
    ]);
    expect(rows.map((m: any) => new Date(m.createdAt).getTime())).toEqual([
      BASE_TIME,
      BASE_TIME + 1000,
      BASE_TIME + 2000,
    ]);
    expect(rows[0].content.metadata.signal.attributes).toMatchObject({
      messageId: 'h0',
      authorName: 'User 0',
      authorId: 'user-0',
      source: 'thread-history',
    });
  }, 30_000);

  it('lets a session refusal propagate once, persisting no history and dispatching nothing', async () => {
    const resolveSession = vi.fn(() => {
      throw new ChannelSessionRejectedError('not for you');
    });
    const { adapter, mastra, channels } = await createSetup({ resolveSession });
    const chatThread = createMentionThread(adapter, 'chan-1:t-history-refused', [historyMessage(0), historyMessage(1)]);
    const dispatch = vi.spyOn(channels as any, 'dispatchInboundMessage');

    const rejection = await (channels as any)
      .processChatMessage(chatThread, createMessage('m-trigger', '@TestBot hello'), mastra, new RequestContext())
      .catch((err: unknown) => err);

    expect(rejection).toBeInstanceOf(ChannelSessionRejectedError);
    expect(resolveSession).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(chatThread.post).not.toHaveBeenCalled();
  }, 30_000);
});

/**
 * Holds the stream open until the run's abort signal fires, so a test can
 * observe an in-flight run and stop it. MockLanguageModelV2 rather than aimock:
 * the test needs a deterministic never-finishing stream it can abort mid-flight.
 */
function createHangingModel() {
  const aborted = vi.fn();
  const model = new MockLanguageModelV2({
    doStream: async ({ abortSignal }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'text-start', id: 'text-1' });
          controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Working' });
          abortSignal?.addEventListener('abort', () => {
            aborted();
            controller.error(abortSignal.reason ?? new Error('aborted'));
          });
        },
      }),
    }),
  });
  return { model, aborted };
}

function stopEvent(adapter: any, threadId: string) {
  return {
    adapter,
    channelId: threadId.split(':')[0],
    streamingMessageTs: [],
    threadId,
    threadTs: threadId.split(':')[1],
    userId: 'user-1',
  };
}

describe('AgentControllerChannels native stop', () => {
  it('aborts the in-flight run of the thread when the platform stop button is clicked', async () => {
    const { model, aborted } = createHangingModel();
    const { adapter, controller, mastra, channels } = await createSetup({ model });
    const chatThread = createChatThread(adapter, 'chan-1:t-1');

    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-1', 'long task'),
      mastra,
      new RequestContext(),
    );
    const session = (await controller.getSession('channel:chan-1:t-1'))!;
    await waitFor(() => session.run.isRunning() && model.doStreamCalls.length > 0, { what: 'run in flight' });

    channels.sdk!.processAgentSessionStopped(stopEvent(adapter, 'chan-1:t-1') as any);

    await waitFor(() => aborted.mock.calls.length > 0, { what: 'model stream aborted' });
    await waitFor(() => !session.run.isRunning(), { what: 'run stopped' });
  }, 30_000);

  it('does not create a session when stop is clicked in an unmapped thread', async () => {
    const { adapter, controller, channels } = await createSetup();

    channels.sdk!.processAgentSessionStopped(stopEvent(adapter, 'chan-9:t-9') as any);
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(await controller.getSession('channel:chan-9:t-9')).toBeUndefined();
  }, 30_000);

  it('aborts a resolveSession-routed run without re-resolving the session', async () => {
    const { model, aborted } = createHangingModel();
    const resolveSession = vi.fn(async ({ controller, thread, requestContext }: any) =>
      controller.createSession({
        resourceId: thread.resourceId,
        id: `tenant-acme:${thread.resourceId}`,
        ownerId: controller.id,
        requestContext,
      }),
    );
    const { adapter, controller, mastra, channels } = await createSetup({ model, resolveSession });
    const chatThread = createChatThread(adapter, 'chan-1:t-1');

    await (channels as any).processChatMessage(
      chatThread,
      createMessage('m-1', 'long task'),
      mastra,
      new RequestContext(),
    );
    const session = (await controller.getSession('tenant-acme:channel:chan-1:t-1'))!;
    await waitFor(() => session.run.isRunning() && model.doStreamCalls.length > 0, { what: 'run in flight' });
    const resolveCalls = resolveSession.mock.calls.length;

    channels.sdk!.processAgentSessionStopped(stopEvent(adapter, 'chan-1:t-1') as any);

    await waitFor(() => aborted.mock.calls.length > 0, { what: 'model stream aborted' });
    await waitFor(() => !session.run.isRunning(), { what: 'run stopped' });
    expect(resolveSession).toHaveBeenCalledTimes(resolveCalls);
  }, 30_000);

  it('releases the stop target when the controller deletes the session', async () => {
    const { adapter, controller, mastra, channels } = await createSetup();
    const chatThread = createChatThread(adapter, 'chan-1:t-1');

    await (channels as any).processChatMessage(chatThread, createMessage('m-1', 'hi'), mastra, new RequestContext());
    const dispatched: Map<string, unknown> = (channels as any).dispatchedSessions;
    expect(dispatched.size).toBe(1);

    await controller.deleteSession({ sessionId: 'channel:chan-1:t-1' });

    expect(dispatched.size).toBe(0);
  }, 30_000);
});
