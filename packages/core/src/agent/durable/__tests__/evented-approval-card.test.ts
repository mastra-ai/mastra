/**
 * COR-1795: on an evented run that two workers share, the Slack approval card sometimes never posts.
 * The run pauses for approval, but the thread shows nothing to click.
 *
 * Two Mastra instances share storage, a server cache and a pubsub that delivers each event as JSON, as
 * one reaching other processes does. Both have the agent's channel configured against one chat thread.
 * A starts the run and reads its stream. With `handOff`, A stops taking steps during its model step, so
 * B runs the tool step that asks for approval.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache, MastraServerCache } from '../../../cache';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY, setChannelRenderContext } from '../../../channels/output-processor';
import { renderBuiltInToolEvent } from '../../../channels/stream-helpers';
import type { ToolDisplayFn } from '../../../channels/types';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import type { ChunkType } from '../../../stream/types';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const PLATFORM = 'demo';
const THREAD_ID = 'channel-thread';
const RESOURCE_ID = 'channel-user';
const EXTERNAL_THREAD_ID = `${PLATFORM}:C0001:1700000000.000100`;

/** Stands in for a cache every process reaches, like Redis: channels share state only through one. */
class SharedServerCache extends MastraServerCache {
  private readonly store = new InMemoryServerCache();
  constructor() {
    super({ name: 'shared' });
  }
  get = (key: string) => this.store.get(key);
  listLength = (key: string) => this.store.listLength(key);
  set = (key: string, value: unknown, ttlMs?: number) => this.store.set(key, value, ttlMs);
  listPush = (key: string, value: unknown) => this.store.listPush(key, value);
  listFromTo = (key: string, from: number, to?: number) => this.store.listFromTo(key, from, to);
  delete = (key: string) => this.store.delete(key);
  clear = () => this.store.clear();
  increment = (key: string) => this.store.increment(key);
}

class JsonEventEmitterPubSub extends EventEmitterPubSub {
  override publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

/** One chat thread both processes post to, as a Slack thread is. */
function chatPlatform() {
  const posts: Array<{ host: string; content: unknown; id: string; edits?: string }> = [];
  const deleted = new Set<string>();
  /** Edits these reject, as Slack does once someone deletes the message. */
  let refuseEdit: (id: string, content: unknown) => boolean = () => false;
  /** Milliseconds an edit takes to land, as a slow platform call does. */
  let editDelay: (id: string, content: unknown) => number = () => 0;
  const adapterFor = (host: string) =>
    ({
      name: PLATFORM,
      postMessage: vi.fn(async (_threadId: string, content: unknown) => {
        const id = `m${posts.length + 1}`;
        posts.push({ host, content, id });
        return { id, threadId: EXTERNAL_THREAD_ID, raw: {} };
      }),
      editMessage: async (_threadId: string, id: string, content: unknown) => {
        if (refuseEdit(id, content)) throw new Error('message_not_found');
        const delay = editDelay(id, content);
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        posts.push({ host, content, id, edits: id });
        return { id, threadId: EXTERNAL_THREAD_ID, raw: {} };
      },
      deleteMessage: async (_threadId: string, id: string) => {
        deleted.add(id);
      },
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
    }) as any;
  const cards = () => posts.filter(post => JSON.stringify(post.content).includes('tool_approve:'));
  /** Each message still in the thread, as its last edit left it. */
  const shown = () =>
    posts
      .filter(post => !post.edits && !deleted.has(post.id))
      .map(post => JSON.stringify(posts.filter(p => p.id === post.id).at(-1)!.content));
  return {
    posts,
    adapterFor,
    cards,
    shown,
    deleted,
    refuseEdits: (fn: typeof refuseEdit) => {
      refuseEdit = fn;
    },
    delayEdits: (fn: typeof editDelay) => {
      editDelay = fn;
    },
  };
}

function modelStream(parts: LanguageModelV2StreamPart[], finishReason: 'stop' | 'tool-calls') {
  return {
    stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
      ...parts,
      { type: 'finish', finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    ]),
    rawCall: { rawPrompt: null, rawSettings: {} },
  };
}

type Gate = { entered: () => void; started: Promise<void>; release: () => void; released: Promise<void> };
function gate(): Gate {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => (entered = resolve));
  const released = new Promise<void>(resolve => (release = resolve));
  return { entered, started, release, released };
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function untilChatReady(agent: Agent) {
  const channels = agent.getChannels() as unknown as { chat?: unknown } | null;
  await vi.waitFor(() => expect(channels?.chat).toBeTruthy(), { timeout: 5_000 });
}

/**
 * Runs a channel-backed agent whose tool needs approval until the run parks on it.
 * @param handOff - A stops taking steps during its model step, so B runs the tool step
 * @param liveRender - The run starts with the render context an inbound platform event stashes
 */
async function runUntilParked({
  handOff,
  liveRender,
  streaming = false,
  toolFails = false,
  toolDisplay,
  requesterId,
}: {
  handOff: boolean;
  liveRender: boolean;
  streaming?: boolean;
  toolFails?: boolean;
  toolDisplay?: 'hidden' | 'timeline' | 'grouped' | ToolDisplayFn;
  /** The user whose message started the run, as an inbound platform message sets it. */
  requesterId?: string;
}) {
  const storage = new InMemoryStore();
  const pubsub = new JsonEventEmitterPubSub();
  const cache = new SharedServerCache();
  const platform = chatPlatform();
  const g = gate();
  let modelCalls = 0;
  const deployedOn: string[] = [];
  const model = new MockLanguageModelV2({
    doStream: async () => {
      modelCalls++;
      if (modelCalls === 1) {
        g.entered();
        if (handOff) await g.released;
        return modelStream(
          [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'deploy', input: '{}' }],
          'tool-calls',
        );
      }
      return modelStream(
        [
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'All done.' },
          { type: 'text-end', id: 't' },
        ],
        'stop',
      );
    },
  }) as unknown as LanguageModelV2;

  const instance = (host: string) => {
    const agent = new Agent({
      id: 'approval-agent',
      name: 'Approval Agent',
      instructions: 'Deploy when asked.',
      model,
      memory: new MockMemory({ storage }),
      tools: {
        deploy: createTool({
          id: 'deploy',
          description: 'Deploys.',
          inputSchema: z.object({}),
          requireApproval: true,
          execute: async () => {
            deployedOn.push(host);
            if (toolFails) throw new Error('deploy failed');
            return { deployed: host };
          },
        }),
      },
      channels: { adapters: { [PLATFORM]: { adapter: platform.adapterFor(host), streaming, toolDisplay } } },
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({ agents: { 'approval-agent': agent }, storage, pubsub, cache, logger: false });
    cleanup.push(() => mastra.shutdown());
    return { mastra, agent };
  };

  const a = instance('A');
  const b = instance('B');
  await untilChatReady(a.agent);
  await untilChatReady(b.agent);
  const memoryStore = (await storage.getStore('memory'))!;
  await memoryStore.saveThread({
    thread: {
      id: THREAD_ID,
      resourceId: RESOURCE_ID,
      title: 'a channel conversation',
      metadata: {
        channel_platform: PLATFORM,
        channel_externalThreadId: EXTERNAL_THREAD_ID,
        channel_externalChannelId: 'demo:C0001',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });

  await a.mastra.startWorkers();
  if (handOff) await b.mastra.startWorkers();

  const requestContext = new RequestContext();
  if (liveRender) {
    const channels = a.agent.getChannels() as any;
    const render = channels._buildRenderContext(channels.chat.thread(EXTERNAL_THREAD_ID), PLATFORM, { requesterId });
    if (requesterId) setChannelRenderContext(requestContext, render);
    else requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);
  }

  const output = await a.mastra.getAgent('approval-agent').stream('Deploy it.', {
    memory: { thread: THREAD_ID, resource: RESOURCE_ID },
    requireToolApproval: true,
    maxSteps: 3,
    requestContext,
  });
  const chunks: ChunkType<any>[] = [];
  void (async () => {
    for await (const chunk of output.fullStream) chunks.push(chunk);
  })();

  if (handOff) {
    await g.started;
    const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
    const stopped = a.mastra.stopWorkers({ drainTimeout: 10_000 });
    await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
    g.release();
    await stopped;
  }
  await vi.waitFor(() => expect(chunks.some(chunk => chunk.type === 'tool-call-approval')).toBe(true), {
    timeout: 15_000,
  });
  /** Clicks a card button on the process the platform's webhooks reach, A unless given. */
  const click = (action: 'tool_approve' | 'tool_deny', on: 'A' | 'B' = 'A') => {
    const channels = (on === 'A' ? a : b).agent.getChannels() as any;
    return channels.sdk.processAction({
      actionId: `${action}:call-1`,
      adapter: channels.adapters[PLATFORM],
      messageId: platform.cards()[0]!.id,
      threadId: EXTERNAL_THREAD_ID,
      thread: { id: EXTERNAL_THREAD_ID, channelId: 'demo:C0001', isDM: false },
      user: { userId: 'U1', userName: 'alice', fullName: 'alice', isBot: false, isMe: false },
      raw: {},
    });
  };
  return { platform, click, deployedOn };
}

describe('an evented run that asks for approval posts one approval card', () => {
  for (const liveRender of [true, false]) {
    const started = liveRender ? 'from a platform event' : 'with no platform event';
    it(`when one process runs every step, started ${started}`, async () => {
      const { platform } = await runUntilParked({ handOff: false, liveRender });
      await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
      expect(platform.cards()[0]!.host).toBe('A');
    }, 30_000);

    it(`when another process runs the tool step, started ${started}`, async () => {
      const { platform } = await runUntilParked({ handOff: true, liveRender });
      await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
    }, 30_000);
  }

  for (const action of ['tool_approve', 'tool_deny'] as const) {
    it(`answering the card another process posted with ${action} resumes the run and replies in the thread`, async () => {
      const { platform, click, deployedOn } = await runUntilParked({ handOff: true, liveRender: true });
      await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
      expect(deployedOn).toHaveLength(0);
      await click(action);
      await vi.waitFor(
        () => expect(platform.posts.some(post => JSON.stringify(post.content).includes('All done.'))).toBe(true),
        { timeout: 15_000 },
      );
      expect(platform.cards()).toHaveLength(1);
      expect(deployedOn).toHaveLength(action === 'tool_approve' ? 1 : 0);
    }, 30_000);
  }
});

/**
 * COR-1796: the run finishes, but the card someone answered stays on "Approved by alice" and the tool as
 * running. With `handOff`, B posts the card and A, which reads the run's stream, renders the tool's outcome.
 */
describe('the approval card someone answered ends on what the tool did', () => {
  const lastEditOf = (platform: ReturnType<typeof chatPlatform>, id: string) =>
    JSON.stringify(platform.posts.filter(post => post.edits === id).at(-1)?.content ?? null);
  /** Waits for the run's reply, so the run is over before the next test reuses its thread. */
  const untilReplied = (platform: ReturnType<typeof chatPlatform>) =>
    vi.waitFor(
      () => expect(platform.posts.some(post => JSON.stringify(post.content).includes('All done.'))).toBe(true),
      { timeout: 15_000 },
    );

  for (const handOff of [false, true]) {
    for (const streaming of [false, true]) {
      const where = `${handOff ? 'another process posted' : 'the reading process posted'}, ${streaming ? 'streaming' : 'static'} display`;

      it(`approved and completed, when ${where}`, async () => {
        const { platform, click } = await runUntilParked({ handOff, liveRender: true, streaming });
        await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
        const card = platform.cards()[0]!.id;
        await click('tool_approve');
        await untilReplied(platform);
        await vi.waitFor(() => expect(lastEditOf(platform, card)).toContain('deployed'));
        expect(platform.shown().filter(message => message.includes('⋯'))).toEqual([]);
        expect(platform.deleted.has(card)).toBe(false);
        expect(lastEditOf(platform, card)).not.toContain('Approved by');
      }, 30_000);

      it(`approved and completed before the click's own edit landed, when ${where}`, async () => {
        const { platform, click } = await runUntilParked({ handOff, liveRender: true, streaming });
        await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
        const card = platform.cards()[0]!.id;
        // The tool finishes while the platform is still applying "Approved by alice".
        platform.delayEdits((id, content) => (id === card && JSON.stringify(content).includes('Approved by') ? 50 : 0));
        await click('tool_approve');
        await untilReplied(platform);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(lastEditOf(platform, card)).toContain('deployed');
        expect(platform.shown().filter(message => message.includes('⋯'))).toEqual([]);
      }, 30_000);

      it(`approved and failed, when ${where}`, async () => {
        const { platform, click } = await runUntilParked({ handOff, liveRender: true, streaming, toolFails: true });
        await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
        const card = platform.cards()[0]!.id;
        await click('tool_approve');
        await untilReplied(platform);
        await vi.waitFor(() => expect(lastEditOf(platform, card)).toContain('deploy failed'));
        expect(platform.shown().filter(message => message.includes('⋯'))).toEqual([]);
        expect(platform.deleted.has(card)).toBe(false);
      }, 30_000);

      it(`denied, when ${where}`, async () => {
        const { platform, click } = await runUntilParked({ handOff, liveRender: true, streaming });
        await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
        const card = platform.cards()[0]!.id;
        await click('tool_deny');
        await untilReplied(platform);
        await vi.waitFor(() => expect(lastEditOf(platform, card)).toContain('alice'));
        expect(platform.shown().filter(message => message.includes('⋯'))).toEqual([]);
        expect(platform.deleted.has(card)).toBe(false);
        expect(lastEditOf(platform, card)).not.toContain('tool_approve:');
      }, 30_000);
    }
  }

  for (const streaming of [false, true]) {
    for (const outcome of ['completed', 'failed', 'denied'] as const) {
      it(`retires the other process's running card when the card's own process handles the click and ${outcome}, ${streaming ? 'streaming' : 'static'} display`, async () => {
        const { platform, click } = await runUntilParked({
          handOff: true,
          liveRender: true,
          streaming,
          toolFails: outcome === 'failed',
        });
        await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
        const card = platform.cards()[0]!;
        // A posted the running card; B, which posted the approval card, gets the click.
        expect(card.host).toBe('B');
        await click(outcome === 'denied' ? 'tool_deny' : 'tool_approve', 'B');
        await untilReplied(platform);
        const expected = { completed: 'deployed', failed: 'deploy failed', denied: 'alice' }[outcome];
        await vi.waitFor(() => expect(lastEditOf(platform, card.id)).toContain(expected));
        await vi.waitFor(() => expect(platform.shown().filter(message => message.includes('⋯'))).toEqual([]));
        expect(platform.deleted.has(card.id)).toBe(false);
      }, 30_000);
    }
  }

  for (const toolDisplay of ['timeline', 'grouped'] as const) {
    for (const handOff of [false, true]) {
      for (const toolFails of [false, true]) {
        const where = `${handOff ? 'another process posted' : 'the reading process posted'}, ${toolDisplay} display`;
        it(`settles the card of an approved call that ${toolFails ? 'failed' : 'completed'}, when ${where}`, async () => {
          const { platform, click } = await runUntilParked({
            handOff,
            liveRender: true,
            streaming: true,
            toolDisplay,
            toolFails,
          });
          await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
          const card = platform.cards()[0]!.id;
          await click('tool_approve');
          await untilReplied(platform);
          const settled = toolFails ? "It didn't complete" : '*deploy* ✓';
          await vi.waitFor(() => expect(lastEditOf(platform, card)).toContain(settled));
          expect(lastEditOf(platform, card)).toContain('Approved by alice');
        }, 30_000);
      }
    }
  }

  for (const streaming of [false, true]) {
    it(`keeps a card of unknown audience's outcome out of the channel when that card is gone, ${streaming ? 'streaming' : 'static'} display`, async () => {
      // The reading process didn't post the card, so it can't know whether everyone saw it.
      const { platform, click } = await runUntilParked({ handOff: true, liveRender: true, streaming });
      await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
      const card = platform.cards()[0]!.id;
      const running = platform.posts.find(post => !post.edits && post.id !== card)!.id;
      let refused = 0;
      platform.refuseEdits((id, content) => {
        const refuse = id === card && JSON.stringify(content).includes('deployed');
        if (refuse) refused++;
        return refuse;
      });
      await click('tool_approve');
      await untilReplied(platform);
      expect(refused).toBeGreaterThan(0);
      expect(platform.posts.filter(post => JSON.stringify(post.content).includes('deployed'))).toEqual([]);
      expect(platform.deleted.has(running)).toBe(false);
    }, 30_000);

    it(`keeps a hidden-mode card's settlement out of the channel when that card is gone, ${streaming ? 'streaming' : 'static'} display`, async () => {
      const { platform, click } = await runUntilParked({
        handOff: true,
        liveRender: true,
        streaming,
        toolDisplay: 'hidden',
      });
      await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
      const card = platform.cards()[0]!.id;
      // The click's own edit lands; the card is deleted before the tool's outcome settles it.
      let refused = 0;
      platform.refuseEdits(id => {
        const refuse = id === card && platform.posts.some(post => post.edits === card);
        if (refuse) refused++;
        return refuse;
      });
      await click('tool_approve');
      await untilReplied(platform);
      expect(refused).toBeGreaterThan(0);
      expect(platform.posts.filter(post => !post.edits && JSON.stringify(post.content).includes('alice'))).toEqual([]);
    }, 30_000);
  }

  /** Shows each outcome to the requester alone; renders everything else as built-in cards. */
  const requesterOutcomes: ToolDisplayFn = event => {
    if (event.kind === 'result' || event.kind === 'error') {
      return { kind: 'post', message: `secret ${event.kind}`, visibility: 'requester' };
    }
    if (event.kind === 'approved' || event.kind === 'denied') return undefined;
    return { kind: 'post', message: renderBuiltInToolEvent(event, 'cards') };
  };

  for (const streaming of [false, true]) {
    for (const toolFails of [false, true]) {
      it(`keeps a requester-only ${toolFails ? 'error' : 'result'} out of the channel without ephemeral messages, ${streaming ? 'streaming' : 'static'} display`, async () => {
        // The fake platform has no ephemeral messages, and the reading process can't tell who saw the card.
        const renderer = vi.fn(requesterOutcomes);
        const { platform, click } = await runUntilParked({
          handOff: true,
          liveRender: true,
          streaming,
          toolFails,
          toolDisplay: renderer,
          requesterId: 'U1',
        });
        await vi.waitFor(() => expect(platform.cards()).toHaveLength(1));
        await click('tool_approve');
        await untilReplied(platform);
        expect(renderer.mock.calls.some(([event]) => event.kind === (toolFails ? 'error' : 'result'))).toBe(true);
        expect(platform.posts.filter(post => JSON.stringify(post.content).includes('secret'))).toEqual([]);
      }, 30_000);
    }
  }
});
