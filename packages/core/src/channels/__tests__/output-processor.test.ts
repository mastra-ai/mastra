import { describe, it, expect, vi, beforeAll } from 'vitest';

import { restoreRequestContext, snapshotRequestContextEntries } from '../../agent/request-context-snapshot';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { AgentChannels } from '../agent-channels';
import { getChatModule } from '../chat-lazy';
import {
  ChatChannelOutputProcessor,
  CHAT_CHANNEL_RENDER_CONTEXT_KEY,
  setChannelRenderContext,
} from '../output-processor';

// ---------------------------------------------------------------------------
// Test runner
// ---------------------------------------------------------------------------
//
// The channels rendering pipeline routes agent stream chunks to the chat
// platform via `ChatChannelOutputProcessor`. These tests drive the processor
// directly with canned chunks and assert against a flat recording of every
// platform call (`chatThread.post()`, `startTyping()`, `adapter.editMessage()`).

type Call =
  | { kind: 'post'; arg: unknown }
  | { kind: 'postEphemeral'; user: string; arg: unknown; options: unknown }
  | { kind: 'startTyping'; status: string | undefined }
  | { kind: 'editMessage'; threadId: string; messageId: string; content: unknown };

function createRecording() {
  const calls: Call[] = [];
  let nextMessageId = 1;

  const adapter: any = {
    name: 'test',
    postMessage: vi.fn().mockResolvedValue({ id: 'fallback', text: '' }),
    editMessage: vi.fn(async (threadId: string, messageId: string, content: unknown) => {
      calls.push({ kind: 'editMessage', threadId, messageId, content });
    }),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    addReaction: vi.fn().mockResolvedValue(undefined),
    removeReaction: vi.fn().mockResolvedValue(undefined),
    handleWebhook: vi.fn().mockResolvedValue(new Response('ok')),
    initialize: vi.fn().mockResolvedValue(undefined),
    fetchMessages: vi.fn().mockResolvedValue([]),
    encodeThreadId: vi.fn((...parts: string[]) => parts.join(':')),
    decodeThreadId: vi.fn((id: string) => id.split(':')),
    channelIdFromThreadId: vi.fn((id: string) => id.split(':').slice(0, 2).join(':')),
    renderFormatted: vi.fn((t: string) => t),
    fetchThread: vi.fn().mockResolvedValue(null),
    startTyping: vi.fn().mockResolvedValue(undefined),
    parseMessage: vi.fn((raw: unknown) => raw),
    userName: 'TestBot',
  };

  const chatThread: any = {
    id: 'test:c1:t1',
    channelId: 'test:c1',
    isDM: false,
    post: vi.fn(async (content: unknown) => {
      calls.push({ kind: 'post', arg: content });
      return { id: `m${nextMessageId++}`, text: typeof content === 'string' ? content : '' };
    }),
    postEphemeral: vi.fn(async (user: string, content: unknown, options: unknown) => {
      calls.push({ kind: 'postEphemeral', user, arg: content, options });
      return { id: `e${nextMessageId++}`, threadId: 'test:c1:t1', usedFallback: false, raw: {} };
    }),
    startTyping: vi.fn(async (status: string | undefined) => {
      calls.push({ kind: 'startTyping', status });
    }),
  };

  return { calls, adapter, chatThread };
}

function makeChannels(
  opts: {
    streaming?: boolean | { updateIntervalMs?: number };
    textFormat?: 'markdown' | 'plain';
    textDisplay?: 'show' | 'hidden';
    onAbort?: 'flush' | 'discard';
    toolDisplay?: 'cards' | 'text' | 'timeline' | 'grouped' | 'hidden' | ((event: any, ctx: any) => any);
    typingStatus?: boolean | ((chunk: any, ctx: any) => any);
    cards?: boolean;
    formatToolCall?: (info: {
      toolName: string;
      args: Record<string, unknown>;
      result: unknown;
      isError?: boolean;
    }) => string | Record<string, unknown> | null;
    logger?: any;
    formatError?: (error: Error, context: unknown) => string;
  } = {},
) {
  const recording = createRecording();
  const adapterConfig: Record<string, unknown> = {
    adapter: recording.adapter,
    streaming: opts.streaming ?? false,
  };
  if (opts.textFormat !== undefined) adapterConfig.textFormat = opts.textFormat;
  if (opts.textDisplay !== undefined) adapterConfig.textDisplay = opts.textDisplay;
  if (opts.onAbort !== undefined) adapterConfig.onAbort = opts.onAbort;
  if (opts.toolDisplay !== undefined) adapterConfig.toolDisplay = opts.toolDisplay;
  if (opts.typingStatus !== undefined) adapterConfig.typingStatus = opts.typingStatus;
  if (opts.cards !== undefined) adapterConfig.cards = opts.cards;
  if (opts.formatToolCall !== undefined) adapterConfig.formatToolCall = opts.formatToolCall;
  if (opts.formatError !== undefined) adapterConfig.formatError = opts.formatError;
  const channels = new AgentChannels({
    adapters: { test: adapterConfig as any },
  });
  if (opts.logger) (channels as any).__setLogger(opts.logger);
  return { channels, ...recording };
}

async function drive(
  channels: AgentChannels,
  chunks: any[],
  chatThread: any,
  approvalContext?: { toolCallId: string; messageId: string },
  requestContext: Map<string, unknown> = new Map(),
  requesterId?: string,
) {
  const render = (channels as any)._buildRenderContext(chatThread, 'test', { approvalContext, requesterId });
  const processor = new ChatChannelOutputProcessor();
  requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);
  const state: Record<string, unknown> = {};

  // The output processor needs a terminal chunk (step-finish with
  // isContinued !== true, or error) to close the queue and flush.
  // Auto-append one if the test chunks don't already end with a terminal.
  const last = chunks[chunks.length - 1];
  const hasTerminal =
    last && ((last.type === 'step-finish' && last.payload?.stepResult?.isContinued !== true) || last.type === 'error');
  const effective = hasTerminal
    ? chunks
    : [...chunks, { type: 'step-finish', payload: { stepResult: { isContinued: false } } }];

  for (const chunk of effective) {
    await processor.processOutputStream({
      part: chunk,
      state,
      requestContext: { get: (key: string) => requestContext.get(key) } as any,
    } as any);
  }
}

// Drain a StreamingPlan's underlying iterable so we can assert on the
// pieces that would have been streamed to the platform.
async function drainStreamingPlan(plan: any): Promise<Array<string | Record<string, unknown>>> {
  const pieces: Array<string | Record<string, unknown>> = [];
  for await (const piece of plan.stream as AsyncIterable<string | Record<string, unknown>>) {
    pieces.push(piece);
  }
  return pieces;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ChatChannelOutputProcessor', () => {
  beforeAll(async () => {
    // Card/CardText etc. are looked up via chatModule() at call time, so we
    // need to prime the lazy import before the consumer runs.
    await getChatModule();
  });

  describe('buffered text (streaming disabled)', () => {
    it('accumulates text-deltas and posts once on step-finish', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'Hello' } },
          { type: 'text-delta', payload: { text: ', ' } },
          { type: 'text-delta', payload: { text: 'world!' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toEqual([{ kind: 'post', arg: { markdown: 'Hello, world!' } }]);
    });

    it('strips zero-width characters before posting', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: '\u200BHi\u200C\uFEFF' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'post')).toEqual([{ kind: 'post', arg: { markdown: 'Hi' } }]);
    });

    it('skips empty/whitespace-only buffers', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: '   ' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'post')).toEqual([]);
    });
  });

  describe('textFormat reply dialect', () => {
    it('static driver with no textFormat posts the final reply as { markdown } (default)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: '**bold** reply' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toEqual([{ kind: 'post', arg: { markdown: '**bold** reply' } }]);
    });

    it("static driver with textFormat: 'plain' posts the final reply as a bare string", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, textFormat: 'plain' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: '**bold** reply' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toEqual([{ kind: 'post', arg: '**bold** reply' }]);
    });

    it('streaming buffered fallback posts { markdown } by default when the streaming post fails', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true });
      const { StreamingPlan } = await getChatModule();
      chatThread.post.mockImplementation(async (content: unknown) => {
        if (content instanceof StreamingPlan) {
          throw new Error('streaming unsupported');
        }
        calls.push({ kind: 'post', arg: content });
        return { id: 'fallback-1', text: '' };
      });

      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'Hel' } },
          { type: 'text-delta', payload: { text: 'lo!' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toEqual([{ kind: 'post', arg: { markdown: 'Hello!' } }]);
    });

    it("streaming buffered fallback posts a bare string under textFormat: 'plain'", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, textFormat: 'plain' });
      const { StreamingPlan } = await getChatModule();
      chatThread.post.mockImplementation(async (content: unknown) => {
        if (content instanceof StreamingPlan) {
          throw new Error('streaming unsupported');
        }
        calls.push({ kind: 'post', arg: content });
        return { id: 'fallback-1', text: '' };
      });

      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'Hel' } },
          { type: 'text-delta', payload: { text: 'lo!' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toEqual([{ kind: 'post', arg: 'Hello!' }]);
    });

    it('static driver whitespace-only reply in markdown mode posts nothing', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: ' \u200B \n ' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toEqual([]);
    });

    it('error posts stay a plain string regardless of textFormat', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(channels, [{ type: 'error', payload: { error: new Error('boom') } }], chatThread);

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect((posts[0] as any).arg).toBe('❌ Error: boom');
    });

    it.each([false, true])("hands formatError the run's request context (streaming: %s)", async streaming => {
      const formatError = vi.fn((_error: Error, _context: unknown) => 'custom feedback');
      const { channels, calls, chatThread } = makeChannels({ streaming, formatError });
      const runContext = new Map<string, unknown>([['controller', { sessionId: 'session-1' }]]);
      const error = new Error('boom');
      await drive(channels, [{ type: 'error', payload: { error } }], chatThread, undefined, runContext);

      expect(formatError).toHaveBeenCalledOnce();
      const [formatted, context] = formatError.mock.calls[0]!;
      expect(formatted).toBe(error);
      expect((context as { requestContext: Map<string, unknown> }).requestContext.get('controller')).toEqual({
        sessionId: 'session-1',
      });
      expect(calls.filter(c => c.kind === 'post').map(c => (c as any).arg)).toEqual(['custom feedback']);
    });
  });

  describe('Unicode joiners (ZWNJ/ZWJ) in buffered replies', () => {
    // Content matrix — each entry carries a meaningful internal U+200C (ZWNJ)
    // or U+200D (ZWJ) that must survive the buffered cleanup.
    const SURFER = '\u{1F3C4}\u{1F3FC}\u200D\u2642\uFE0F'; // 🏄🏼‍♂️ surfer + skin tone + ZWJ + male sign
    const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'; // 👨‍👩‍👧 man + ZWJ + woman + ZWJ + girl
    const HEART_ON_FIRE = '\u2764\uFE0F\u200D\u{1F525}'; // ❤️‍🔥 heart + VS16 + ZWJ + fire
    const RAINBOW_FLAG = '\u{1F3F3}\uFE0F\u200D\u{1F308}'; // 🏳️‍🌈 flag + VS16 + ZWJ + rainbow
    const PERSIAN = 'می\u200Cخواهم'; // internal ZWNJ
    const COMPOUND = SURFER + FAMILY + HEART_ON_FIRE + RAINBOW_FLAG + PERSIAN;

    // The surfer's ZWJ arrives in its own delta, so a joiner split across
    // chunks is exercised by both buffered paths.
    const COMPOUND_DELTAS = [
      '\u{1F3C4}\u{1F3FC}', // surfer + skin tone
      '\u200D', // ZWJ alone
      '\u2642\uFE0F', // male sign + VS16
      FAMILY,
      HEART_ON_FIRE,
      RAINBOW_FLAG,
      PERSIAN,
    ];

    const deltas = (...pieces: string[]) => pieces.map(text => ({ type: 'text-delta', payload: { text } }));
    const stepFinish = { type: 'step-finish', payload: {} };
    const finish = { type: 'finish', payload: {} };
    const formats: Array<{ label: string; textFormat: 'markdown' | 'plain' | undefined }> = [
      { label: 'markdown', textFormat: undefined },
      { label: 'plain', textFormat: 'plain' },
    ];
    const expectedPost = (cleaned: string, textFormat: 'markdown' | 'plain' | undefined) =>
      textFormat === 'plain' ? cleaned : { markdown: cleaned };
    const onlyPosts = (calls: Call[]) => calls.filter(c => c.kind === 'post');

    // Make the initial StreamingPlan post reject so the buffered fallback runs.
    const rejectStreamingPost = async (chatThread: any, calls: Call[]) => {
      const { StreamingPlan } = await getChatModule();
      chatThread.post.mockImplementation(async (content: unknown) => {
        if (content instanceof StreamingPlan) throw new Error('streaming unsupported');
        calls.push({ kind: 'post', arg: content });
        return { id: 'fallback-1', text: '' };
      });
    };

    it.each(formats)('static buffered reply preserves internal ZWJ/ZWNJ ($label)', async ({ textFormat }) => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, textFormat });
      await drive(channels, [...deltas(...COMPOUND_DELTAS), stepFinish, finish], chatThread);

      expect(onlyPosts(calls)).toEqual([{ kind: 'post', arg: expectedPost(COMPOUND, textFormat) }]);
    });

    it.each(formats)(
      'static buffered reply trims edge ZWNJ/ZWJ but keeps internal ones ($label)',
      async ({ textFormat }) => {
        const { channels, calls, chatThread } = makeChannels({ streaming: false, textFormat });
        await drive(
          channels,
          [...deltas('\u200D\u200C', 'Hello\u200D ', '\u200Cworld', '\u200C\u200D'), stepFinish, finish],
          chatThread,
        );

        expect(onlyPosts(calls)).toEqual([{ kind: 'post', arg: expectedPost('Hello\u200D \u200Cworld', textFormat) }]);
      },
    );

    it.each(formats)('static buffered reply still removes U+200B/U+FEFF padding ($label)', async ({ textFormat }) => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, textFormat });
      await drive(channels, [...deltas('\u200BHi', '\uFEFF there', '\u200B'), stepFinish, finish], chatThread);

      expect(onlyPosts(calls)).toEqual([{ kind: 'post', arg: expectedPost('Hi there', textFormat) }]);
    });

    it.each(formats)(
      'static buffered reply trims whitespace around a single-codepoint emoji ($label)',
      async ({ textFormat }) => {
        const { channels, calls, chatThread } = makeChannels({ streaming: false, textFormat });
        await drive(channels, [...deltas('  \u{1F600}  '), stepFinish, finish], chatThread);

        expect(onlyPosts(calls)).toEqual([{ kind: 'post', arg: expectedPost('\u{1F600}', textFormat) }]);
      },
    );

    it.each(formats)(
      'static buffered reply posts nothing for joiner/zero-width-only input ($label)',
      async ({ textFormat }) => {
        const { channels, calls, chatThread } = makeChannels({ streaming: false, textFormat });
        await drive(channels, [...deltas('\u200B', '\u200C\u200D \n ', '\uFEFF'), stepFinish, finish], chatThread);

        expect(onlyPosts(calls)).toEqual([]);
      },
    );

    it.each(formats)('failed-stream buffered fallback preserves internal ZWJ/ZWNJ ($label)', async ({ textFormat }) => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, textFormat });
      await rejectStreamingPost(chatThread, calls);
      await drive(channels, [...deltas(...COMPOUND_DELTAS), stepFinish, finish], chatThread);

      expect(onlyPosts(calls)).toEqual([{ kind: 'post', arg: expectedPost(COMPOUND, textFormat) }]);
    });

    it.each(formats)(
      'failed-stream buffered fallback trims edge ZWNJ/ZWJ but keeps internal ones ($label)',
      async ({ textFormat }) => {
        const { channels, calls, chatThread } = makeChannels({ streaming: true, textFormat });
        await rejectStreamingPost(chatThread, calls);
        await drive(
          channels,
          [...deltas('\u200D\u200C', 'Hello\u200D ', '\u200Cworld', '\u200C\u200D'), stepFinish, finish],
          chatThread,
        );

        expect(onlyPosts(calls)).toEqual([{ kind: 'post', arg: expectedPost('Hello\u200D \u200Cworld', textFormat) }]);
      },
    );

    it('live streaming forwards compound-emoji deltas unchanged', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true });
      await drive(channels, [...deltas(...COMPOUND_DELTAS), stepFinish, finish], chatThread);

      const posts = onlyPosts(calls);
      expect(posts).toHaveLength(1);
      const plan = (posts[0] as Extract<Call, { kind: 'post' }>).arg as any;
      expect(plan).toBeInstanceOf((await getChatModule()).StreamingPlan);
      expect(await drainStreamingPlan(plan)).toEqual(COMPOUND_DELTAS);
    });

    // Guard: the buffered cleanup must stay linear. An anchored-alternation
    // edge trim backtracks quadratically over a long interior run of the
    // padding class, so a 200k-char interior run would take tens of seconds and
    // blow this timeout; the single-pass scan completes in well under a second.
    it('static buffered cleanup stays linear over a long interior run', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      const text = `a${' '.repeat(200_000)}b`;
      await drive(channels, [...deltas(text), stepFinish, finish], chatThread);

      expect(onlyPosts(calls)).toEqual([{ kind: 'post', arg: { markdown: text } }]);
    }, 3000);
  });

  describe("textDisplay: 'hidden'", () => {
    const reply = [
      { type: 'text-start', payload: { id: 'x' } },
      { type: 'text-delta', payload: { text: 'Running the tests now.' } },
      { type: 'text-end', payload: { id: 'x' } },
    ];

    it('posts no reply text with the static driver', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, textDisplay: 'hidden' });
      await drive(
        channels,
        [...reply, { type: 'step-finish', payload: {} }, { type: 'finish', payload: {} }],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'post')).toEqual([]);
    });

    it('opens no streaming post with the streaming driver', async () => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: true,
        toolDisplay: 'hidden',
        textDisplay: 'hidden',
      });
      await drive(
        channels,
        [...reply, { type: 'step-finish', payload: {} }, { type: 'finish', payload: {} }],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'post')).toEqual([]);
    });

    it('still renders tool cards and errors', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, textDisplay: 'hidden' });
      await drive(
        channels,
        [
          ...reply,
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' }, result: 'sunny' },
          },
          { type: 'error', payload: { error: new Error('boom') } },
        ],
        chatThread,
      );
      const posts = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      expect(posts).toContain('❌ Error: boom');
      expect(posts.some(p => typeof p === 'object' && p !== null && !('markdown' in p))).toBe(true);
      expect(JSON.stringify(posts)).not.toContain('Running the tests now.');
    });

    it('still shows the typing status while hidden text streams', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, textDisplay: 'hidden' });
      await drive(
        channels,
        [...reply, { type: 'step-finish', payload: {} }, { type: 'finish', payload: {} }],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toContain('is typing…');
    });

    it('passes text through to the agent stream unchanged', async () => {
      const { channels, chatThread } = makeChannels({ streaming: false, textDisplay: 'hidden' });
      const render = (channels as any)._buildRenderContext(chatThread, 'test', {});
      const requestContext = { get: (key: string) => (key === CHAT_CHANNEL_RENDER_CONTEXT_KEY ? render : undefined) };
      const processor = new ChatChannelOutputProcessor();
      const part = { type: 'text-delta', payload: { text: 'kept' } };
      const out = await processor.processOutputStream({ part, state: {}, requestContext } as any);
      expect(out).toBe(part);
    });
  });

  describe('streaming session (streaming enabled)', () => {
    it('opens a StreamingPlan on first text-delta and feeds it pieces until step-finish', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'Hel' } },
          { type: 'text-delta', payload: { text: 'lo!' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      const plan = (posts[0] as Extract<Call, { kind: 'post' }>).arg as any;
      expect(plan).toBeInstanceOf((await getChatModule()).StreamingPlan);
      expect(await drainStreamingPlan(plan)).toEqual(['Hel', 'lo!']);
    });

    it('does not open a StreamingPlan for whitespace and zero-width-only text', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: ' \n\t' } },
          { type: 'text-delta', payload: { text: '\u200B\u200C\u200D\uFEFF' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toEqual([]);
    });

    it('opens a StreamingPlan on meaningful text and preserves surrounding whitespace chunks', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: ' \u200B ' } },
          { type: 'text-delta', payload: { text: 'Hello' } },
          { type: 'text-delta', payload: { text: ' ' } },
          { type: 'text-delta', payload: { text: 'world' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      const plan = (posts[0] as Extract<Call, { kind: 'post' }>).arg as any;
      expect(await drainStreamingPlan(plan)).toEqual([' \u200B ', 'Hello', ' ', 'world']);
    });

    it('forwards updateIntervalMs onto the StreamingPlan options', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: { updateIntervalMs: 250 } });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'x' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const plan = (calls.find(c => c.kind === 'post') as Extract<Call, { kind: 'post' }>).arg as any;
      expect(plan.options.updateIntervalMs).toBe(250);
    });

    it('opens a fresh session for each step (closes on step-finish)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'first' } },
          { type: 'finish', payload: {} },
          { type: 'step-finish', payload: { stepResult: { isContinued: true } } },
          { type: 'text-delta', payload: { text: 'second' } },
          { type: 'finish', payload: {} },
          { type: 'step-finish', payload: { stepResult: { isContinued: false } } },
        ],
        chatThread,
      );
      const plans = calls.filter(c => c.kind === 'post');
      expect(plans).toHaveLength(2);
      expect(await drainStreamingPlan((plans[0] as Extract<Call, { kind: 'post' }>).arg)).toEqual(['first']);
      expect(await drainStreamingPlan((plans[1] as Extract<Call, { kind: 'post' }>).arg)).toEqual(['second']);
    });

    it("with streaming and undefined toolDisplay, defaults to 'cards'", async () => {
      // The default is always `'cards'` regardless of streaming —
      // `'timeline'`/`'grouped'` require StreamingPlan and aren't available
      // on every platform, so users opt in explicitly. With streaming on,
      // `'cards'` closes the streaming session, posts the card, and reopens
      // on the next chunk.
      const { channels, calls, chatThread } = makeChannels({ streaming: true });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'thinking ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      // Tool renders as discrete cards (post + edit), not as task_updates.
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(edits.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('toolDisplay modes', () => {
    it("'timeline': emits task_update chunks into the streaming session (one task per tool)", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'timeline' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'thinking ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' }, result: 'sunny' },
          },
          { type: 'text-delta', payload: { text: 'done' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      // Text-before-tools triggers a session flush so the leading text posts
      // as its own platform message; the tool widget + trailing text post as
      // a second message. Without the flush, Slack's AI Assistant widget
      // would always render tasks above text within a single post.
      expect(posts).toHaveLength(2);
      expect(calls.find(c => c.kind === 'editMessage')).toBeUndefined();

      // First post: streaming text only (no task_update chunks).
      const firstPost = (posts[0] as Extract<Call, { kind: 'post' }>).arg as any;
      const firstDrained = await drainStreamingPlan(firstPost);
      const firstText = firstDrained.filter((p): p is string => typeof p === 'string').join('');
      expect(firstText).toContain('thinking');

      // Second post: tool widget + trailing text.
      const planArg = (posts[1] as Extract<Call, { kind: 'post' }>).arg as any;
      // `'timeline'` mode tells StreamingPlan to render each task inline.
      expect(planArg.options?.groupTasks).toBe('timeline');

      const drained = await drainStreamingPlan(planArg);
      const taskUpdates = drained.filter(
        (p): p is { type: 'task_update'; status: string; id: string; output?: string; details?: string } =>
          typeof p === 'object' && (p as any).type === 'task_update',
      );
      expect(taskUpdates).toHaveLength(2);
      expect(taskUpdates[0]).toMatchObject({ id: 't1', status: 'in_progress' });
      expect(taskUpdates[1]).toMatchObject({ id: 't1', status: 'complete' });
      // The completion chunk must not repeat `details` — Chat SDK appends to
      // the existing task entry by id, so re-sending would render duplicates.
      expect(taskUpdates[1].details).toBeUndefined();
      const text = drained.filter((p): p is string => typeof p === 'string').join('');
      expect(text).toContain('done');
    });

    it("'grouped': renders task_updates inside a single plan block (groupTasks: 'plan')", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-call',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'rainy' },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      const planArg = (posts[0] as Extract<Call, { kind: 'post' }>).arg as any;
      expect(planArg.options?.groupTasks).toBe('plan');

      const drained = await drainStreamingPlan(planArg);
      const taskUpdates = drained.filter(
        (p): p is { type: 'task_update'; id: string; status: string } =>
          typeof p === 'object' && (p as any).type === 'task_update',
      );
      // 2 tools × 2 updates each (in_progress + complete) → 4 chunks total.
      expect(taskUpdates).toHaveLength(4);
      expect(new Set(taskUpdates.map(t => t.id))).toEqual(new Set(['t1', 't2']));
    });

    it("'grouped': one fixed plan header; rows show the tool's description when it has one", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: {
              toolCallId: 't1',
              toolName: 'execute_command',
              args: { description: 'Listing the repo root', command: 'ls -la' },
            },
          },
          {
            type: 'tool-call',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: {
              toolCallId: 't1',
              toolName: 'execute_command',
              args: { description: 'Listing the repo root', command: 'ls -la' },
              result: 'ok',
            },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'NYC' }, result: 'rainy' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      const drained = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg as any);

      const planUpdates = drained.filter(
        (p): p is { type: 'plan_update'; title: string } => typeof p === 'object' && (p as any).type === 'plan_update',
      );
      // The header is set once and never echoes a row title.
      expect(planUpdates.map(p => p.title)).toEqual(['Working…']);

      const starts = drained.filter(
        (p): p is { type: 'task_update'; id: string; title?: string; status: string } =>
          typeof p === 'object' && (p as any).type === 'task_update' && (p as any).status === 'in_progress',
      );
      expect(starts.map(t => t.title)).toEqual(['Listing the repo root', 'weather NYC']);
    });

    it("'grouped': keeps one plan open across per-step finish chunks", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'rainy' },
          },
          { type: 'text-delta', payload: { text: 'first ' } },
          { type: 'finish', payload: {} },
          { type: 'step-finish', payload: { stepResult: { isContinued: true } } },
          { type: 'text-delta', payload: { text: 'second' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
          { type: 'step-finish', payload: { stepResult: { isContinued: false } } },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      const drained = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg);
      expect(drained.filter((piece): piece is string => typeof piece === 'string').join('')).toBe('first second');
      const taskUpdates = drained.filter(
        (piece): piece is { type: 'task_update'; id: string } =>
          typeof piece === 'object' && (piece as any).type === 'task_update',
      );
      expect(new Set(taskUpdates.map(update => update.id))).toEqual(new Set(['t1', 't2']));
    });

    it("'grouped': posts a text opener as its own message before the first tool", async () => {
      // Slack renders plan tasks above the text inside one post, so an
      // "On it — checking X first" opener streamed into the same session
      // would land under the widget. Flush it as its own message, then let
      // every later step accumulate under the one widget.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'On it — checking the weather first.' } },
          { type: 'text-end', payload: {} },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'rainy' },
          },
          { type: 'finish', payload: {} },
          { type: 'step-finish', payload: { stepResult: { isContinued: true } } },
          { type: 'text-delta', payload: { text: 'Rainy there, trying LA. ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
          { type: 'step-finish', payload: { stepResult: { isContinued: true } } },
          { type: 'text-delta', payload: { text: 'Sunny in LA.' } },
          { type: 'finish', payload: {} },
          { type: 'step-finish', payload: { stepResult: { isContinued: false } } },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(2);

      const opener = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg);
      expect(opener.filter((piece): piece is string => typeof piece === 'string').join('')).toBe(
        'On it — checking the weather first.',
      );
      expect(opener.some(piece => typeof piece === 'object' && (piece as any).type === 'task_update')).toBe(false);

      const rest = await drainStreamingPlan((posts[1] as Extract<Call, { kind: 'post' }>).arg);
      expect(rest.filter((piece): piece is string => typeof piece === 'string').join('')).toBe(
        'Rainy there, trying LA. Sunny in LA.',
      );
      const taskUpdates = rest.filter(
        (piece): piece is { type: 'task_update'; id: string } =>
          typeof piece === 'object' && (piece as any).type === 'task_update',
      );
      expect(new Set(taskUpdates.map(update => update.id))).toEqual(new Set(['t1', 't2']));
    });

    it("'grouped': a memory event before the first tool neither pins the opener nor steals the header", async () => {
      // OM recall fires before the model says anything. It sets its own
      // "Updating memory" header, which must not count as "tools have
      // started": the opener still flushes on its own (with the memory row)
      // and the first tool row still brings the `Working…` header.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          {
            type: 'data-om-activation',
            data: { cycleId: 'a1', operationType: 'observation', tokensActivated: 100, observationTokens: 10 },
          },
          { type: 'text-delta', payload: { text: 'On it — checking the weather first.' } },
          { type: 'text-end', payload: {} },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'rainy' },
          },
          { type: 'text-delta', payload: { text: 'Rainy.' } },
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(2);

      const opener = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg);
      expect(opener.filter((piece): piece is string => typeof piece === 'string').join('')).toBe(
        'On it — checking the weather first.',
      );
      const planTitles = (pieces: (string | object)[]) =>
        pieces
          .filter((p): p is { type: 'plan_update'; title: string } => (p as any).type === 'plan_update')
          .map(p => p.title);
      expect(planTitles(opener)).toEqual(['Updating memory']);
      expect(opener.some(piece => (piece as any).type === 'task_update' && (piece as any).id === 't1')).toBe(false);

      const rest = await drainStreamingPlan((posts[1] as Extract<Call, { kind: 'post' }>).arg);
      expect(planTitles(rest)).toEqual(['Working…']);
      expect(rest.filter((piece): piece is string => typeof piece === 'string').join('')).toBe('Rainy.');
    });

    it("'grouped': a resumed run whose tool-result arrives without its tool-call still gets the header", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      (channels as any).pendingApprovalCards.set('t1', {
        displayName: 'weather',
        argsSummary: 'NYC',
        startedAt: Date.now() - 1000,
        messageId: 'pending-card-1',
      });
      await drive(
        channels,
        [
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      const drained = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg);
      const planUpdates = drained.filter(
        (p): p is { type: 'plan_update'; title: string } => typeof p === 'object' && (p as any).type === 'plan_update',
      );
      expect(planUpdates.map(p => p.title)).toEqual(['Working…']);
      const taskUpdates = drained.filter(
        (p): p is { type: 'task_update'; id: string; status: string; title: string } =>
          typeof p === 'object' && (p as any).type === 'task_update',
      );
      expect(taskUpdates).toEqual([expect.objectContaining({ id: 't1', status: 'complete', title: 'weather NYC' })]);
    });

    for (const toolDisplay of ['timeline', 'grouped'] as const) {
      for (const isError of [false, true]) {
        it(`'${toolDisplay}': settling an approved call's card keeps the Plan open for rows still running (${isError ? 'error' : 'result'})`, async () => {
          const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay });
          (channels as any).pendingApprovalCards.set('t1', {
            displayName: 'weather',
            argsSummary: 'NYC',
            startedAt: Date.now() - 1000,
            messageId: 'card-1',
            approval: true,
            private: false,
          });
          const outcome = isError
            ? { type: 'tool-error', payload: { toolCallId: 't1', toolName: 'weather', args: {}, error: 'boom' } }
            : { type: 'tool-result', payload: { toolCallId: 't1', toolName: 'weather', args: {}, result: 'sunny' } };
          await drive(
            channels,
            [
              // A resumed background tool re-sends its call before its outcome, beside a tool still running.
              { type: 'tool-call', payload: { toolCallId: 't2', toolName: 'search', args: {} } },
              { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: {} } },
              outcome,
              { type: 'tool-result', payload: { toolCallId: 't2', toolName: 'search', args: {}, result: 'found' } },
              { type: 'finish', payload: {} },
            ],
            chatThread,
            { toolCallId: 't1', messageId: 'card-1' },
          );

          expect(calls.filter(c => c.kind === 'editMessage').map(c => (c as any).messageId)).toContain('card-1');
          const posts = calls.filter(c => c.kind === 'post');
          expect(posts).toHaveLength(1);
          const drained = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg);
          const last = new Map<string, string>();
          for (const piece of drained) {
            if (typeof piece === 'object' && (piece as any).type === 'task_update') {
              last.set((piece as any).id, (piece as any).status);
            }
          }
          // A failed tool's row is `complete` with ⚠ details, so one failure doesn't flip the Plan header.
          expect(Object.fromEntries(last)).toEqual({ t1: 'complete', t2: 'complete' });
        });
      }
    }

    it("'grouped': an opener before a result-only first tool row still posts on its own", async () => {
      // Same resumed-approval shape, but the model speaks first. The split
      // lives with the header logic, so a `tool-result` (or `tool-error`)
      // that opens the widget flushes the opener exactly like a `tool-call`.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      (channels as any).pendingApprovalCards.set('t1', {
        displayName: 'weather',
        argsSummary: 'NYC',
        startedAt: Date.now() - 1000,
        messageId: 'pending-card-1',
      });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'Resuming the weather check.' } },
          { type: 'text-end', payload: {} },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'text-delta', payload: { text: 'Sunny.' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(2);

      const opener = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg);
      expect(opener).toEqual(['Resuming the weather check.']);

      const rest = await drainStreamingPlan((posts[1] as Extract<Call, { kind: 'post' }>).arg);
      expect(rest.filter(p => typeof p === 'object' && (p as any).type === 'plan_update')).toEqual([
        expect.objectContaining({ title: 'Working…' }),
      ]);
      expect(rest.some(p => typeof p === 'object' && (p as any).type === 'task_update' && (p as any).id === 't1')).toBe(
        true,
      );
      expect(rest.filter((p): p is string => typeof p === 'string').join('')).toBe('Sunny.');
    });

    it("'timeline': one fixed plan header per message, never a per-row echo", async () => {
      // Timeline shares the header rule with grouped: rows carry the tool
      // detail, so the header is a fixed label rather than the current row's
      // title (which used to be re-pushed on every result). Timeline still
      // flushes before each sequential tool, so each tool is its own post.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'timeline' });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'rainy' },
          },
          {
            type: 'tool-call',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(2);
      for (const [i, expectedTitle] of [['weather NYC'], ['weather LA']].entries()) {
        const drained = await drainStreamingPlan((posts[i] as Extract<Call, { kind: 'post' }>).arg);
        const planUpdates = drained.filter(
          (p): p is { type: 'plan_update'; title: string } =>
            typeof p === 'object' && (p as any).type === 'plan_update',
        );
        expect(planUpdates.map(p => p.title)).toEqual(['Working…']);
        const starts = drained.filter(
          (p): p is { type: 'task_update'; title: string; status: string } =>
            typeof p === 'object' && (p as any).type === 'task_update' && (p as any).status === 'in_progress',
        );
        expect(starts.map(t => t.title)).toEqual(expectedTitle);
      }
    });

    it("flushes pending OM tasks as 'complete' before closing the session", async () => {
      // OM buffering runs async in the background — if the session closes
      // before `buffering-end` arrives, the chat-SDK plan widget flips any
      // still-`in_progress` task to an error icon. The streaming driver
      // optimistically marks pending OM tasks complete on close so the
      // "Saving to memory…" row doesn't visually error out.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hello' } },
          {
            type: 'data-om-buffering-start',
            data: { cycleId: 'cyc-1', operationType: 'observation' },
          },
          // No buffering-end before finish — the background work hasn't
          // resolved by the time the stream closes.
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      const planArg = (posts[0] as Extract<Call, { kind: 'post' }>).arg as any;
      const drained = await drainStreamingPlan(planArg);
      const taskUpdates = drained.filter(
        (p): p is { type: 'task_update'; id: string; status: string; title: string } =>
          typeof p === 'object' && (p as any).type === 'task_update',
      );
      const omUpdates = taskUpdates.filter(t => t.id === 'om-buffer:cyc-1');
      expect(omUpdates).toHaveLength(2);
      expect(omUpdates[0]).toMatchObject({ status: 'in_progress', title: 'Saving to memory…' });
      expect(omUpdates[1]).toMatchObject({ status: 'complete', title: 'Saving to memory…' });
    });

    it('coalesces consecutive observation activations into one aggregated row', async () => {
      // Activation chunks fire one-per-cycle, but reflection runs typically
      // emit a burst of them in a row. Instead of stacking N "Recalled
      // memory" rows, the driver rolls them into a single `om-activation`
      // task that updates in place with the running totals.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hello' } },
          {
            type: 'data-om-activation',
            data: {
              cycleId: 'a1',
              operationType: 'observation',
              tokensActivated: 1000,
              observationTokens: 100,
            },
          },
          {
            type: 'data-om-activation',
            data: {
              cycleId: 'a2',
              operationType: 'observation',
              tokensActivated: 2000,
              observationTokens: 200,
            },
          },
          {
            type: 'data-om-activation',
            data: {
              cycleId: 'a3',
              operationType: 'observation',
              tokensActivated: 3000,
              observationTokens: 300,
            },
          },
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      const drained = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg as any);
      const taskUpdates = drained.filter(
        (p): p is { type: 'task_update'; id: string; status: string; title: string; details?: string } =>
          typeof p === 'object' && (p as any).type === 'task_update',
      );
      const activations = taskUpdates.filter(t => t.id === 'om-activation');
      // All three activation chunks should target the same stable id with
      // running totals — the SDK plan widget updates the row in place.
      expect(activations).toHaveLength(3);
      expect(activations[0]).toMatchObject({
        title: 'Recalled memory',
        details: '-1k message tokens, +0.1k memory tokens',
      });
      expect(activations[1]).toMatchObject({
        title: 'Recalled memory (2x)',
        details: '-3k message tokens, +0.3k memory tokens',
      });
      expect(activations[2]).toMatchObject({
        title: 'Recalled memory (3x)',
        details: '-6k message tokens, +0.6k memory tokens',
      });

      // A meaningful plan title should be set on first OM event so memory-only
      // runs don't show the chat-SDK default ("Thinking completed").
      const planUpdates = drained.filter(
        (p): p is { type: 'plan_update'; title: string } => typeof p === 'object' && (p as any).type === 'plan_update',
      );
      expect(planUpdates.some(p => p.title === 'Updating memory')).toBe(true);
    });

    it('resets the recall aggregator when a non-observation chunk interrupts the sequence', async () => {
      // Two separate activation bursts separated by a text-delta should not
      // be merged into one row — the aggregator must reset on any non-
      // observation-activation chunk.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'a' } },
          {
            type: 'data-om-activation',
            data: { cycleId: 'a1', operationType: 'observation', tokensActivated: 1000, observationTokens: 100 },
          },
          {
            type: 'data-om-activation',
            data: { cycleId: 'a2', operationType: 'observation', tokensActivated: 2000, observationTokens: 200 },
          },
          // Interruption — recall sequence must reset here.
          { type: 'text-delta', payload: { text: 'b' } },
          {
            type: 'data-om-activation',
            data: { cycleId: 'a3', operationType: 'observation', tokensActivated: 500, observationTokens: 50 },
          },
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      const drained = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg as any);
      const activations = drained.filter(
        (p): p is { type: 'task_update'; id: string; title: string; details?: string } =>
          typeof p === 'object' && (p as any).type === 'task_update' && (p as any).id === 'om-activation',
      );
      // 3 pushes: 2 from first burst (1x, 2x), 1 from post-interrupt burst.
      expect(activations).toHaveLength(3);
      expect(activations[0]).toMatchObject({ title: 'Recalled memory' });
      expect(activations[1]).toMatchObject({ title: 'Recalled memory (2x)' });
      // After the text-delta interrupt, recall starts from 1x again with only
      // the new totals — not 3x with merged totals from the prior burst.
      expect(activations[2]).toMatchObject({
        title: 'Recalled memory',
        details: '-0.5k message tokens, +0.1k memory tokens',
      });
    });

    it("'cards' mode skips OM events entirely (no plan widget for memory-only work)", async () => {
      // OM events render into the Plan widget, which only makes sense in
      // 'timeline'/'grouped' where tool calls already live there. In non-plan
      // modes the OM rows would either flash a phantom plan widget or land
      // alongside the cards — both inconsistent with the mode contract.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'cards' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hello' } },
          {
            type: 'data-om-buffering-start',
            data: { cycleId: 'cyc-1', operationType: 'observation' },
          },
          {
            type: 'data-om-buffering-end',
            data: { cycleId: 'cyc-1', operationType: 'observation', tokensBuffered: 1000, outputTokens: 500 },
          },
          {
            type: 'data-om-activation',
            data: { cycleId: 'a1', operationType: 'observation', tokensActivated: 1000, observationTokens: 100 },
          },
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      const StreamingPlan = (await getChatModule()).StreamingPlan;
      const posts = calls.filter(c => c.kind === 'post');
      const planPosts = posts.filter(p => (p as Extract<Call, { kind: 'post' }>).arg instanceof StreamingPlan);
      // Text streaming still produces a session; OM produces nothing extra.
      const allDrained = (
        await Promise.all(planPosts.map(p => drainStreamingPlan((p as Extract<Call, { kind: 'post' }>).arg)))
      ).flat();
      const taskUpdates = allDrained.filter(p => typeof p === 'object' && (p as any).type === 'task_update');
      const planUpdates = allDrained.filter(p => typeof p === 'object' && (p as any).type === 'plan_update');
      expect(taskUpdates).toHaveLength(0);
      // No OM-driven "Updating memory" plan title either.
      expect(planUpdates.find((p: any) => p.title === 'Updating memory')).toBeUndefined();
    });

    it("streaming + 'cards': approval edits the running tool card in place (no second post)", async () => {
      // Regression: previously the approval handler ignored toolMessageIds
      // and always posted a fresh approval message, leaving the original
      // running card stranded above it. The fix prefers editing the stashed
      // running-card messageId so the approval buttons replace the running
      // card in place — and the eventual tool-result edits the same message.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'cards' });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
          },
          {
            type: 'tool-call-approval',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      const StreamingPlan = (await getChatModule()).StreamingPlan;
      const posts = calls.filter(c => c.kind === 'post');
      const cardPosts = posts.filter(p => !((p as Extract<Call, { kind: 'post' }>).arg instanceof StreamingPlan));
      // Only ONE platform post — the original running card.
      expect(cardPosts).toHaveLength(1);
      // Both the approval and the tool-result should edit that same message.
      const edits = calls.filter(c => c.kind === 'editMessage') as Extract<Call, { kind: 'editMessage' }>[];
      expect(edits).toHaveLength(2);
      expect(edits[0]!.messageId).toBe('m1');
      expect(edits[1]!.messageId).toBe('m1');
    });

    it.each([true, false])(
      'gives each approval of one sub-agent its own buttons, no longer than before (streaming: %s, #30443)',
      async streaming => {
        const { channels, calls, chatThread } = makeChannels({ streaming, toolDisplay: 'cards' });
        const approval = (delegatedToolCallId?: string) => ({
          type: 'tool-call-approval',
          payload: { toolCallId: 't1', delegatedToolCallId, toolName: 'weather', args: {} },
        });
        await drive(
          channels,
          [
            approval('toolu_01AAAAAAAAAAAAAAAAAAAAAA'),
            approval('toolu_01BBBBBBBBBBBBBBBBBBBBBB'),
            approval(),
            { type: 'finish', payload: {} },
          ] as any,
          chatThread,
        );

        const values = [...JSON.stringify(calls).matchAll(/"id":"tool_approve:t1".*?"value":("(?:[^"\\]|\\.)*")/g)].map(
          m => JSON.parse(m[1]!) as string,
        );
        expect(values).toHaveLength(3);
        const [first, second, own] = values as [string, string, string];
        expect(first).not.toBe(second);
        expect(first.length).toBeLessThanOrEqual(own.length);
      },
    );

    it('skips the approval card but still returns the chunk when the channels decline to render it', async () => {
      const { channels, calls, chatThread } = makeChannels({ toolDisplay: 'cards' });
      const shouldRender = vi.spyOn(channels, 'shouldRenderToolApproval').mockResolvedValue(false);
      const processor = new ChatChannelOutputProcessor(channels);
      const render = (channels as any)._buildRenderContext(chatThread, 'test');
      const requestContext = { get: (key: string) => (key === CHAT_CHANNEL_RENDER_CONTEXT_KEY ? render : undefined) };
      const state: Record<string, unknown> = {};
      const approval = {
        type: 'tool-call-approval',
        payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
      };

      for (const part of [
        { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } } },
        approval,
        { type: 'step-finish', payload: { stepResult: { isContinued: false } } },
      ]) {
        const returned = await processor.processOutputStream({ part, state, requestContext } as any);
        expect(returned).toBe(part);
      }

      expect(shouldRender).toHaveBeenCalledWith(requestContext, 'weather');
      expect(JSON.stringify(calls)).not.toContain('tool_approve:');
    });

    it("'cards' approval does not push plan/task rows (no flash plan widget)", async () => {
      // The built-in approval handler used to push plan_update + task_update
      // unconditionally before posting the Block Kit card, which produced a
      // one-row Plan widget that closed immediately after — visual noise in
      // modes where tool calls live out-of-band.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'cards' });
      await drive(
        channels,
        [
          {
            type: 'tool-call-approval',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
          },
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      // The approval card should be posted out-of-band, but no Plan widget
      // (StreamingPlan post) should appear for the approval itself.
      const StreamingPlan = (await getChatModule()).StreamingPlan;
      const posts = calls.filter(c => c.kind === 'post');
      const planPosts = posts.filter(p => (p as Extract<Call, { kind: 'post' }>).arg instanceof StreamingPlan);
      expect(planPosts).toHaveLength(0);
      // The approval card itself is posted as a non-StreamingPlan message.
      expect(posts.length).toBeGreaterThan(0);
    });

    it("'grouped' approval still pushes plan/task rows (no regression)", async () => {
      // Plan-rendering modes should keep parking the approval row in the
      // plan before closing the session and posting the card — otherwise the
      // SDK plan would close mid-tool with the row still "in progress" and
      // flip to ⚠.
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'grouped' });
      await drive(
        channels,
        [
          {
            type: 'tool-call-approval',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
          },
          { type: 'finish', payload: {} },
        ] as any,
        chatThread,
      );

      const StreamingPlan = (await getChatModule()).StreamingPlan;
      const posts = calls.filter(c => c.kind === 'post');
      const planPosts = posts.filter(p => (p as Extract<Call, { kind: 'post' }>).arg instanceof StreamingPlan);
      expect(planPosts).toHaveLength(1);
      const drained = await drainStreamingPlan((planPosts[0] as Extract<Call, { kind: 'post' }>).arg);
      const taskUpdates = drained.filter(
        (p): p is { type: 'task_update'; id: string; status: string; details?: string } =>
          typeof p === 'object' && (p as any).type === 'task_update',
      );
      const planUpdates = drained.filter(
        (p): p is { type: 'plan_update'; title: string } => typeof p === 'object' && (p as any).type === 'plan_update',
      );
      // One task_update parking the row, one plan_update titled for the
      // approval request.
      expect(taskUpdates).toHaveLength(1);
      expect(taskUpdates[0]).toMatchObject({ id: 't1', status: 'complete', details: 'Requesting user approval…' });
      expect(planUpdates.some(p => p.title.startsWith('Requesting approval:'))).toBe(true);
    });

    it("'hidden': drops tool-call/result chunks entirely (no card, no task_update)", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'hidden' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'thinking ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' }, result: 'sunny' },
          },
          { type: 'text-delta', payload: { text: 'done' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      // Streaming text still posts; tools render nothing.
      // Hidden mode flushes pending text on tool-call so the leading text
      // posts before the silent tool runs (otherwise the user sees the
      // typing status with no leading message until the tool resolves).
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(2);
      expect(calls.find(c => c.kind === 'editMessage')).toBeUndefined();

      const allDrained = (
        await Promise.all(posts.map(p => drainStreamingPlan((p as Extract<Call, { kind: 'post' }>).arg)))
      ).flat();
      const taskUpdates = allDrained.filter(p => typeof p === 'object' && (p as any).type === 'task_update');
      expect(taskUpdates).toHaveLength(0);
      const text = allDrained.filter((p): p is string => typeof p === 'string').join('');
      expect(text).toContain('thinking');
      expect(text).toContain('done');
    });

    it("'timeline' without streaming: warns once and falls back to cards", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, toolDisplay: 'timeline' });
      const warn = vi.fn();
      (channels as any).__setLogger({
        info: vi.fn(),
        warn,
        error: vi.fn(),
        debug: vi.fn(),
      });

      // Two runs in a row — the warn should fire on the first and stay quiet on the second.
      const chunks = [
        {
          type: 'tool-call',
          payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' } },
        },
        {
          type: 'tool-result',
          payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Vancouver' }, result: 'sunny' },
        },
        { type: 'finish', payload: {} },
      ];
      await drive(channels, chunks, chatThread);
      await drive(channels, chunks, chatThread);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("toolDisplay: 'timeline' requires streaming: true");

      // Fallback behavior should be `'cards'`: running card posted, edited on result.
      const posts = calls.filter(c => c.kind === 'post');
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(posts.length).toBeGreaterThan(0);
      expect(edits.length).toBeGreaterThan(0);
    });

    it("'timeline' with parallel tool calls: each gets its own task entry", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'timeline' });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          { type: 'tool-call', payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'rainy' },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't2', toolName: 'weather', args: { city: 'LA' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      const drained = await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg);
      const taskUpdates = drained.filter(
        (p): p is { type: 'task_update'; id: string; status: string } =>
          typeof p === 'object' && (p as any).type === 'task_update',
      );
      expect(taskUpdates.map(t => `${t.id}:${t.status}`)).toEqual([
        't1:in_progress',
        't2:in_progress',
        't1:complete',
        't2:complete',
      ]);
    });

    it("deprecated cards: false maps to toolDisplay: 'text'", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, cards: false });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      // `'text'` mode posts plain-text running and result messages, not Block Kit cards.
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts.length).toBeGreaterThan(0);
      expect(posts.every(p => typeof (p as any).arg === 'string')).toBe(true);
    });

    it('deprecated cards is ignored when toolDisplay is a function (type-bypass case)', async () => {
      // The discriminated union makes this a TS error, but runtime callers
      // (casts, JS, dynamic configs) should still get a function-form
      // resolution untouched by `cards` so the fn drives every event.
      const seen: string[] = [];
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        cards: false,
        toolDisplay: event => {
          seen.push(event.kind);
          if (event.kind === 'result') return { kind: 'post', message: `fn:${event.toolName}=${String(event.result)}` };
          return undefined;
        },
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      // The fn drives the render path: result event fires and the fn's
      // custom message is posted. (Static driver intentionally skips the
      // 'running' event when a fn is set — most fns prefer a single render
      // on result.) Crucially, `cards: false` did not divert to the
      // built-in `'text'` renderer.
      expect(seen).toContain('result');
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts.some(p => (p as any).arg === 'fn:weather=sunny')).toBe(true);
      // No built-in 'text'-mode "Running…" / "Result" plain-text fallback
      // posts (those would show up alongside the fn's custom message).
      expect(posts).toHaveLength(1);
    });

    it.each([
      ['toolDisplay fn returning empty { markdown } posts nothing (empty-markdown guard)', ''],
      ['toolDisplay fn returning whitespace-only { markdown } posts nothing', '  \n\t '],
    ] as const)('%s', async (_title, markdown) => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        toolDisplay: event => {
          if (event.kind === 'result') return { kind: 'post', message: { markdown } };
          return undefined;
        },
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
    });

    it.each([
      ['streaming toolDisplay fn returning empty { markdown } posts nothing', ''],
      ['streaming toolDisplay fn returning whitespace-only { markdown } posts nothing', '  \n\t '],
    ] as const)('%s', async (_title, markdown) => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: true,
        toolDisplay: event => {
          if (event.kind === 'result') return { kind: 'post', message: { markdown } };
          return undefined;
        },
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
      expect(calls.filter(c => c.kind === 'editMessage')).toHaveLength(0);
    });

    it('toolDisplay fn returning non-empty { markdown } posts it through unchanged', async () => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        toolDisplay: event => {
          if (event.kind === 'result') return { kind: 'post', message: { markdown: '**done**' } };
          return undefined;
        },
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect((posts[0] as any).arg).toEqual({ markdown: '**done**' });
    });

    it('deprecated formatToolCall shims into toolDisplay fn for result events', async () => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        formatToolCall: ({ toolName, result }) => `🛠 ${toolName}=${String(result)}`,
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      // The shim only fires on result/error, so the eager "Running…" card from
      // the built-in renderer is suppressed and we just see the custom result text.
      const posts = calls.filter(c => c.kind === 'post');
      const texts = posts.map(p => (p as any).arg).filter((a): a is string => typeof a === 'string');
      expect(texts).toContain('🛠 weather=sunny');
    });
  });

  describe('adaptive typing status', () => {
    it('emits Thinking → Typing → Calling {tool} → Typing transitions', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'reasoning-delta', payload: { text: 'planning' } },
          { type: 'text-delta', payload: { text: 'ok ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Tokyo' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Tokyo' }, result: 'rainy' },
          },
          { type: 'text-delta', payload: { text: 'done' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is thinking…', 'is typing…', 'is calling weather…', 'is typing…', '']);
    });

    it('does not surface channel tools (e.g. add_reaction) in the typing indicator', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'ok ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 'r1', toolName: 'add_reaction', args: { emoji: 'thumbsup' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 'r1', toolName: 'add_reaction', args: { emoji: 'thumbsup' }, result: 'ok' },
          },
          { type: 'text-delta', payload: { text: 'done' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      // Should NEVER contain "is calling add_reaction…"
      expect(typingStatuses).toEqual(['is typing…', '']);
    });

    it('emits "is working…" on the start chunk before other activity', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'start', payload: {} },
          { type: 'text-delta', payload: { text: 'hi' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is working…', 'is typing…', '']);
    });

    it('dedups consecutive same-status calls', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'a' } },
          { type: 'text-delta', payload: { text: 'b' } },
          { type: 'text-delta', payload: { text: 'c' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is typing…', '']);
    });

    it('resets typing status between runs so the next run re-emits its first status', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      // First run:
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'first' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      // Second run (separate output-processor invocation, like a real second message):
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'second' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is typing…', '', 'is typing…', '']);
    });

    it('emits at most one typing status across a run with only empty text-deltas', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: '' } },
          { type: 'text-delta', payload: { text: '' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is typing…', '']);
    });

    it('typingStatus: false disables all typing indicators', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, typingStatus: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hi ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Tokyo' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Tokyo' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'startTyping')).toEqual([]);
    });

    it('typingStatus function receives chunks and can override status', async () => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        typingStatus: (chunk: any) => {
          if (chunk.type === 'text-delta') return 'cooking…';
          if (chunk.type === 'tool-call') return `running ${chunk.payload.toolName}`;
          return undefined;
        },
      });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hi ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Tokyo' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'Tokyo' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['cooking…', 'running weather', '']);
    });

    it('typingStatus function returning false/undefined leaves status unchanged', async () => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        typingStatus: (chunk: any) => (chunk.type === 'text-delta' ? 'first' : undefined),
      });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'a' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          { type: 'text-delta', payload: { text: 'b' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      // Only the text-delta returns a string; tool-call returns undefined so status holds.
      // Second text-delta returns 'first' again but it's de-duped.
      expect(typingStatuses).toEqual(['first', '']);
    });

    it('clears the status when a run ends on a tool call without posting a message (#21880)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, toolDisplay: 'hidden' });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'wait', args: {} } },
          { type: 'tool-result', payload: { toolCallId: 't1', toolName: 'wait', args: {}, result: 'ok' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      // The last platform call must be the empty-status clear so the tool-call
      // status doesn't stay pinned to the thread after the run ends.
      expect(typingStatuses).toEqual(['is calling wait…', '']);
    });

    it('clears the status on error and abort run boundaries', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hi' } },
          { type: 'error', payload: { error: new Error('boom') } },
        ],
        chatThread,
      );
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hi' } },
          { type: 'abort', payload: {} },
        ],
        chatThread,
      );
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is typing…', '', 'is typing…', '']);
    });

    it('clears a status set before the run even when the run sets none itself', async () => {
      // A channel handler may pin a status (e.g. an early "is thinking..."
      // acknowledgement) before dispatching. A run whose stream never maps to
      // a status must still clear it, or it stays on the thread indefinitely.
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        typingStatus: () => undefined,
      });
      await chatThread.startTyping('is thinking...');
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'hi' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      await drive(channels, [{ type: 'finish', payload: {} }], chatThread);
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is thinking...', '', '']);
    });

    it('leaves a status set before the run to the streaming post while the streaming gate is active', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, typingStatus: () => undefined });
      await chatThread.startTyping('is thinking...');
      // A streaming post still in flight when the run ends owns the clear.
      async function* chunks() {
        yield { type: 'text-delta', payload: { text: 'hi' } };
        yield { type: 'finish', payload: {} };
      }
      const adapterConfig = { typingStatus: () => undefined };
      for await (const _ of (channels as any).withTypingStatus(chunks(), chatThread, 'test', adapterConfig, {
        active: true,
      })) {
        // drain
      }
      const typingStatuses = calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status);
      expect(typingStatuses).toEqual(['is thinking...']);
    });

    it('typingStatus function exceptions are swallowed and stream continues', async () => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        typingStatus: () => {
          throw new Error('boom');
        },
      });
      await expect(
        drive(
          channels,
          [
            { type: 'text-delta', payload: { text: 'hi' } },
            { type: 'finish', payload: {} },
          ],
          chatThread,
        ),
      ).resolves.not.toThrow();
      // No status from the throwing function; only the run-end clear.
      expect(calls.filter(c => c.kind === 'startTyping').map(c => (c as any).status)).toEqual(['']);
    });
  });

  describe('tool lifecycle', () => {
    it("keeps the approval card when toolDisplay is 'hidden'", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, toolDisplay: 'hidden' });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          { type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
        ],
        chatThread,
      );

      // Ordinary tool output stays hidden, but the approval card is still
      // posted so the user can approve or deny the pending call.
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect(calls.filter(c => c.kind === 'editMessage')).toHaveLength(0);
      expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_approve:t1');
      expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_deny:t1');
    });

    it('falls back to the approval card when a custom tool renderer returns undefined', async () => {
      const toolDisplay = vi.fn(() => undefined);
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        toolDisplay,
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          { type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
        ],
        chatThread,
      );

      expect(toolDisplay.mock.calls.some(([event]) => event.kind === 'approval')).toBe(true);
      expect(calls.filter(c => c.kind === 'post')).toHaveLength(1);
      expect(calls.filter(c => c.kind === 'editMessage')).toHaveLength(0);
    });

    it('treats whitespace-only custom renderer output as empty', async () => {
      const toolDisplay = vi.fn(() => ({ kind: 'post', message: '   ' }));
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        toolDisplay,
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          { type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
        ],
        chatThread,
      );

      expect(toolDisplay.mock.calls.map(([event]) => event.kind)).toEqual(['approval', 'result']);
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect(calls.filter(c => c.kind === 'editMessage')).toHaveLength(0);
      expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_approve:t1');
      expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_deny:t1');
    });

    it('falls back to the approval card when a custom stream renderer has no static output', async () => {
      const toolDisplay = vi.fn((event: any) =>
        event.kind === 'approval' ? { kind: 'stream', chunk: { type: 'task_update', id: 'approval' } } : undefined,
      );
      const { channels, calls, chatThread } = makeChannels({
        streaming: false,
        toolDisplay,
      });
      await drive(
        channels,
        [
          { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
          { type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
        ],
        chatThread,
      );

      expect(toolDisplay.mock.calls.some(([event]) => event.kind === 'approval')).toBe(true);
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect(calls.filter(c => c.kind === 'editMessage')).toHaveLength(0);
      expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_approve:t1');
      expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_deny:t1');
    });

    // Regression for #22626: the streaming driver handled `tool-call-approval`
    // inline and never consulted `toolDisplayFn`, so a custom renderer could
    // not localize/replace the built-in approval card when `streaming: true`.
    describe('streaming + custom toolDisplay fn receives approval events (#22626)', () => {
      const approvalChunks = [
        { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
        { type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
      ] as any[];

      it('calls the fn with an approval event in streaming mode and posts its message', async () => {
        const toolDisplay = vi.fn((event: any) =>
          event.kind === 'approval' ? { kind: 'post', message: 'CUSTOM APPROVAL' } : undefined,
        );
        const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay });
        await drive(channels, approvalChunks, chatThread);

        const approvalCall = toolDisplay.mock.calls.find(([event]) => event.kind === 'approval');
        expect(approvalCall).toBeDefined();
        expect(approvalCall![0]).toMatchObject({
          kind: 'approval',
          toolCallId: 't1',
          toolName: 'weather',
          args: { city: 'NYC' },
        });
        expect(approvalCall![1]).toEqual({ mode: 'streaming', platform: 'test' });

        const posts = calls.filter(c => c.kind === 'post');
        expect(posts).toHaveLength(1);
        expect((posts[0] as Extract<Call, { kind: 'post' }>).arg).toBe('CUSTOM APPROVAL');
        expect(JSON.stringify(calls)).not.toContain('tool_approve:t1');
      });

      it('edits the custom running card in place with the custom approval message', async () => {
        const toolDisplay = vi.fn((event: any) => {
          if (event.kind === 'running') return { kind: 'post', message: 'RUNNING' };
          if (event.kind === 'approval') return { kind: 'post', message: 'CUSTOM APPROVAL' };
          return undefined;
        });
        const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay });
        await drive(channels, approvalChunks, chatThread);

        const posts = calls.filter(c => c.kind === 'post');
        const edits = calls.filter(c => c.kind === 'editMessage') as Extract<Call, { kind: 'editMessage' }>[];
        expect(posts).toHaveLength(1);
        expect((posts[0] as Extract<Call, { kind: 'post' }>).arg).toBe('RUNNING');
        expect(edits).toHaveLength(1);
        expect(edits[0].messageId).toBe('m1');
        expect(edits[0].content).toBe('CUSTOM APPROVAL');
      });

      it.each([
        ['undefined', () => undefined],
        ['an empty string', () => ({ kind: 'post', message: '' })],
        ['a whitespace-only string', () => ({ kind: 'post', message: ' \n' })],
        ['an empty markdown message', () => ({ kind: 'post', message: { markdown: '  ' } })],
        ['a stream result', () => ({ kind: 'stream', chunk: { type: 'task_update', id: 'approval' } })],
      ])('falls back to the built-in approval card when the fn returns %s', async (_label, render) => {
        const toolDisplay = vi.fn((event: any) => (event.kind === 'approval' ? render() : undefined));
        const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay });
        await drive(channels, approvalChunks, chatThread);

        expect(toolDisplay.mock.calls.some(([event]) => event.kind === 'approval')).toBe(true);
        const posts = calls.filter(c => c.kind === 'post');
        expect(posts).toHaveLength(1);
        expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_approve:t1');
        expect(JSON.stringify((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toContain('tool_deny:t1');
      });

      it('posts the custom approval message in static mode too (driver parity)', async () => {
        const toolDisplay = vi.fn((event: any) =>
          event.kind === 'approval' ? { kind: 'post', message: 'CUSTOM APPROVAL' } : undefined,
        );
        const { channels, calls, chatThread } = makeChannels({ streaming: false, toolDisplay });
        await drive(channels, approvalChunks, chatThread);

        const approvalCall = toolDisplay.mock.calls.find(([event]) => event.kind === 'approval');
        expect(approvalCall![1]).toEqual({ mode: 'static', platform: 'test' });
        const posts = calls.filter(c => c.kind === 'post');
        expect(posts).toHaveLength(1);
        expect((posts[0] as Extract<Call, { kind: 'post' }>).arg).toBe('CUSTOM APPROVAL');
      });
    });

    describe("visibility: 'requester'", () => {
      const approvalChunks = [
        { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
        { type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
      ] as any[];
      const resultChunks = [
        { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'connect', args: {} } },
        { type: 'tool-result', payload: { toolCallId: 't1', toolName: 'connect', args: {}, result: 'link' } },
      ] as any[];
      const privately = (event: any) =>
        event.kind === 'running'
          ? undefined
          : { kind: 'post', message: `PRIVATE ${event.kind}`, visibility: 'requester' };

      it.each([true, false])('shows the approval card only to the requester (streaming: %s)', async streaming => {
        const { channels, calls, chatThread } = makeChannels({ streaming, toolDisplay: privately });
        await drive(channels, approvalChunks, chatThread, undefined, new Map(), 'U1');

        expect(calls.filter(c => c.kind === 'post' || c.kind === 'editMessage')).toEqual([]);
        expect(calls.filter(c => c.kind === 'postEphemeral')).toEqual([
          { kind: 'postEphemeral', user: 'U1', arg: 'PRIVATE approval', options: { fallbackToDM: false } },
        ]);
        expect((channels as any).pendingApprovalCards.get('t1')?.messageId).toMatch(/^e/);
      });

      it.each([true, false])('shows a tool result only to the requester (streaming: %s)', async streaming => {
        const { channels, calls, chatThread } = makeChannels({ streaming, toolDisplay: privately });
        await drive(channels, resultChunks, chatThread, undefined, new Map(), 'U1');

        expect(calls.filter(c => c.kind === 'post')).toEqual([]);
        expect(calls.filter(c => c.kind === 'postEphemeral').map(c => c.arg)).toEqual(['PRIVATE result']);
      });

      it.each([true, false])('never edits a card everyone sees into a private one (streaming: %s)', async streaming => {
        const toolDisplay = (event: any) =>
          event.kind === 'running' ? { kind: 'post', message: 'RUNNING' } : privately(event);
        const { channels, calls, chatThread } = makeChannels({ streaming, toolDisplay });
        await drive(channels, approvalChunks, chatThread, undefined, new Map(), 'U1');

        expect(calls.filter(c => c.kind === 'editMessage')).toEqual([]);
        expect(calls.filter(c => c.kind === 'postEphemeral').map(c => c.arg)).toEqual(['PRIVATE approval']);
      });

      it.each([true, false])(
        'never edits a card everyone sees with a private result (streaming: %s)',
        async streaming => {
          const toolDisplay = (event: any) =>
            event.kind === 'running' ? { kind: 'post', message: 'RUNNING' } : privately(event);
          const { channels, calls, chatThread } = makeChannels({ streaming, toolDisplay });
          (channels as any).pendingApprovalCards.set('t1', { messageId: 'm-public' });
          await drive(channels, [resultChunks[1]], chatThread, undefined, new Map(), 'U1');

          expect(calls.filter(c => c.kind === 'editMessage')).toEqual([]);
          expect(calls.filter(c => c.kind === 'postEphemeral').map(c => c.arg)).toEqual(['PRIVATE result']);
        },
      );

      it.each([true, false])(
        'keeps a result private when editing the private card fails (streaming: %s)',
        async streaming => {
          const toolDisplay = (event: any) =>
            event.kind === 'result' ? { kind: 'post', message: 'RESULT' } : privately(event);
          const { channels, calls, chatThread, adapter } = makeChannels({ streaming, toolDisplay });
          adapter.editMessage.mockRejectedValueOnce(new Error('expired'));
          (channels as any).pendingApprovalCards.set('t1', { messageId: 'ephemeral:1', private: true });
          await drive(channels, [resultChunks[1]], chatThread, undefined, new Map(), 'U1');

          expect(calls.filter(c => c.kind === 'post')).toEqual([]);
          expect(calls.filter(c => c.kind === 'postEphemeral').map(c => [(c as any).user, c.arg])).toEqual([
            ['U1', 'RESULT'],
          ]);
        },
      );

      it.each([true, false])(
        'posts to everyone where the platform has no ephemeral messages (streaming: %s)',
        async streaming => {
          const { channels, calls, chatThread } = makeChannels({ streaming, toolDisplay: privately });
          chatThread.postEphemeral = vi.fn(async () => null);
          await drive(channels, approvalChunks, chatThread, undefined, new Map(), 'U1');

          expect(calls.filter(c => c.kind === 'post').map(c => (c as any).arg)).toEqual(['PRIVATE approval']);
          const card = (channels as any).pendingApprovalCards.get('t1');
          expect(card?.private).toBe(false);
          // Everyone can see it, but it still answers only to the requester.
          expect(card?.requesterOnly).toBe(true);
        },
      );

      it.each([true, false])(
        'never posts to the channel when a card of unknown audience fails to edit (streaming: %s)',
        async streaming => {
          // Another instance posted the card and this one handles the click, so it has no record of
          // whether everyone sees the card.
          const toolDisplay = (event: any) =>
            event.kind === 'result' ? { kind: 'post', message: 'RESULT' } : undefined;
          const { channels, calls, chatThread, adapter } = makeChannels({ streaming, toolDisplay });
          adapter.editMessage.mockRejectedValueOnce(new Error('expired'));
          await drive(
            channels,
            [resultChunks[1]],
            chatThread,
            { toolCallId: 't1', messageId: 'card-1' },
            new Map(),
            'U1',
          );

          expect(calls.filter(c => c.kind === 'post')).toEqual([]);
          expect(calls.filter(c => c.kind === 'postEphemeral').map(c => [(c as any).user, c.arg])).toEqual([
            ['U1', 'RESULT'],
          ]);
        },
      );

      it.each([
        ['the platform has no ephemeral messages', 'U1', true],
        ['nobody is known to have asked', undefined, false],
        ['the platform has no ephemeral messages (static)', 'U1', true, false],
      ] as const)(
        'never broadcasts a replacement for a card of unknown audience when %s',
        async (_label, requesterId, noEphemeral, streaming = true) => {
          const toolDisplay = (event: any) =>
            event.kind === 'result' ? { kind: 'post', message: 'RESULT' } : undefined;
          const { channels, calls, chatThread, adapter } = makeChannels({ streaming, toolDisplay });
          if (noEphemeral) chatThread.postEphemeral = vi.fn(async () => null);
          adapter.editMessage.mockRejectedValueOnce(new Error('expired'));
          await drive(
            channels,
            [resultChunks[1]],
            chatThread,
            { toolCallId: 't1', messageId: 'card-1' },
            new Map(),
            requesterId,
          );

          expect(calls.filter(c => c.kind === 'post')).toEqual([]);
        },
      );

      it(// The static driver posts no running card for a function `toolDisplay`, so only streaming has one.
      'keeps a private running card private when its approval edit fails', async () => {
        // A private running card; the approval falls back to the built-in card, which asks for no visibility.
        const toolDisplay = (event: any) =>
          event.kind === 'running' ? { kind: 'post', message: 'RUNNING', visibility: 'requester' } : undefined;
        const { channels, calls, chatThread, adapter } = makeChannels({ streaming: true, toolDisplay });
        adapter.editMessage.mockRejectedValueOnce(new Error('expired'));
        await drive(channels, approvalChunks, chatThread, undefined, new Map(), 'U1');

        expect(calls.filter(c => c.kind === 'post')).toEqual([]);
        expect(calls.filter(c => c.kind === 'postEphemeral').map(c => (c as any).user)).toEqual(['U1', 'U1']);
        expect((channels as any).pendingApprovalCards.get('t1')?.requesterOnly).toBe(true);
      });

      it('edits the private card a click came from', async () => {
        const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: privately });
        // The click stores the card's id that edits it for the clicker (Slack: its response_url).
        (channels as any).pendingApprovalCards.set('t1', { messageId: 'ephemeral:1', private: true });
        await drive(channels, [resultChunks[1]], chatThread, undefined, new Map(), 'U1');

        expect(calls.filter(c => c.kind === 'post' || c.kind === 'postEphemeral')).toEqual([]);
        expect(calls.filter(c => c.kind === 'editMessage')).toEqual([
          { kind: 'editMessage', threadId: 'test:c1:t1', messageId: 'ephemeral:1', content: 'PRIVATE result' },
        ]);
      });

      it.each([
        ['in a DM', true, 'U1'],
        ['when no person started the run', false, undefined],
      ])('posts to everyone %s', async (_label, isDM, requesterId) => {
        const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: privately });
        chatThread.isDM = isDM;
        await drive(channels, approvalChunks, chatThread, undefined, new Map(), requesterId);

        expect(calls.filter(c => c.kind === 'postEphemeral')).toEqual([]);
        expect(calls.filter(c => c.kind === 'post').map(c => (c as any).arg)).toEqual(['PRIVATE approval']);
      });
    });

    it('posts running card on tool-call and edits it with the result on tool-result', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const posts = calls.filter(c => c.kind === 'post');
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(posts).toHaveLength(1); // running card
      expect(edits).toHaveLength(1); // result edit on same messageId
      expect((edits[0] as Extract<Call, { kind: 'editMessage' }>).messageId).toBe('m1');
    });

    it('edits the existing running card on tool-call-approval (no second post)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-call-approval',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
        ],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'post')).toHaveLength(1); // running card only
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(edits).toHaveLength(1);
      expect((edits[0] as Extract<Call, { kind: 'editMessage' }>).messageId).toBe('m1');
    });

    it('uses the pendingApprovalCards entry when tool-result arrives without a matching tool-call (resumed run)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      // Pre-seed a pending card as if the click handler posted the "Approved ⋯" card.
      (channels as any).pendingApprovalCards.set('t1', {
        displayName: 'weather',
        argsSummary: 'NYC',
        startedAt: Date.now() - 1000,
        messageId: 'pending-card-1',
      });
      await drive(
        channels,
        [
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(edits).toHaveLength(1);
      expect((edits[0] as Extract<Call, { kind: 'editMessage' }>).messageId).toBe('pending-card-1');
      expect((channels as any).pendingApprovalCards.has('t1')).toBe(false); // consumed
    });

    it('seeds tool tracking from approvalContext so result edits the original card', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
        { toolCallId: 't1', messageId: 'seeded-card' },
      );
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(edits).toHaveLength(1);
      expect((edits[0] as Extract<Call, { kind: 'editMessage' }>).messageId).toBe('seeded-card');
    });

    it('ignores an answered card named by a plain request context value, as a request body could supply', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      const render = (channels as any)._buildRenderContext(chatThread, 'test', {});
      const requestContext = new Map<string, unknown>([[CHAT_CHANNEL_RENDER_CONTEXT_KEY, render]]);
      const processor = new ChatChannelOutputProcessor();
      const state: Record<string, unknown> = {};
      const send = (part: any) =>
        processor.processOutputStream({
          part,
          state,
          requestContext: { get: (key: string) => requestContext.get(key) } as any,
        } as any);

      await send({ type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } });
      requestContext.set(
        CHAT_CHANNEL_RENDER_CONTEXT_KEY,
        JSON.parse(JSON.stringify({ approvalContext: { toolCallId: 't1', messageId: 'someone-elses-message' } })),
      );
      await send({
        type: 'tool-result',
        payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
      });
      await send({ type: 'step-finish', payload: { stepResult: { isContinued: false } } });

      const edits = calls.filter((c): c is Extract<Call, { kind: 'editMessage' }> => c.kind === 'editMessage');
      expect(edits.map(edit => edit.messageId)).toEqual(['m1']);
    });

    it('skips channel-emitted tool reactions (add_reaction / remove_reaction)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'add_reaction', args: { emoji: '👍' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'add_reaction', args: {}, result: 'ok' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'post')).toEqual([]);
      expect(calls.filter(c => c.kind === 'editMessage')).toEqual([]);
    });

    it("honors toolDisplay function form returning { kind: 'post' } (custom result rendering)", async () => {
      const recording = createRecording();
      const channels = new AgentChannels({
        adapters: {
          test: {
            adapter: recording.adapter,
            toolDisplay: event => {
              if (event.kind !== 'result') return undefined;
              return { kind: 'post', message: `🛠 ${event.toolName}=${String(event.result)}` };
            },
          },
        },
      });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        recording.chatThread,
      );
      // The fn skipped the `running` event (returned undefined), then
      // rendered `result` once — exactly one post.
      const posts = recording.calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect(posts[0]).toEqual({ kind: 'post', arg: '🛠 weather=sunny' });
    });

    it("toolDisplay: 'text' renders plain-text per-tool messages (no Block Kit)", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, toolDisplay: 'text' });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      // Running post + result edit, both plain strings (no Block Kit object).
      const posts = calls.filter(c => c.kind === 'post');
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(posts).toHaveLength(1);
      expect(edits).toHaveLength(1);
      expect(typeof (posts[0] as Extract<Call, { kind: 'post' }>).arg).toBe('string');
      expect(typeof (edits[0] as Extract<Call, { kind: 'editMessage' }>).content).toBe('string');
    });

    it('toolDisplay fn returning undefined skips the event silently', async () => {
      const recording = createRecording();
      const channels = new AgentChannels({
        adapters: {
          test: {
            adapter: recording.adapter,
            // Always skip.
            toolDisplay: () => undefined,
          },
        },
      });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        recording.chatThread,
      );
      const posts = recording.calls.filter(c => c.kind === 'post');
      const edits = recording.calls.filter(c => c.kind === 'editMessage');
      expect(posts).toHaveLength(0);
      expect(edits).toHaveLength(0);
    });

    it('streaming + toolDisplay fn opens a session for a stream result by default', async () => {
      const boundary = {
        type: 'task_update' as const,
        id: 'tool-weather',
        title: 'Weather',
        status: 'in_progress' as const,
      };
      const { channels, calls, chatThread } = makeChannels({
        streaming: true,
        toolDisplay: event => (event.kind === 'running' ? { kind: 'stream', chunk: boundary } : undefined),
      });

      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect(await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toEqual([boundary]);
    });

    it('streaming + openIfEmpty: false skips tool lifecycle chunks without an active session', async () => {
      const { channels, calls, chatThread } = makeChannels({
        streaming: true,
        toolDisplay: event => ({
          kind: 'stream',
          chunk: {
            type: 'task_update',
            id: event.toolCallId,
            title: event.displayName,
            status: event.kind === 'running' ? 'in_progress' : 'complete',
          },
          openIfEmpty: false,
        }),
      });

      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          {
            type: 'tool-call',
            payload: { toolCallId: 't2', toolName: 'calendar', args: {} },
          },
          {
            type: 'tool-error',
            payload: { toolCallId: 't2', toolName: 'calendar', args: {}, error: new Error('unavailable') },
          },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
    });

    it('streaming + openIfEmpty: false appends to an active session without affecting later text', async () => {
      const boundary = {
        type: 'task_update' as const,
        id: 'tool-weather',
        title: 'Weather',
        status: 'in_progress' as const,
      };
      const { channels, calls, chatThread } = makeChannels({
        streaming: true,
        toolDisplay: event =>
          event.kind === 'running' ? { kind: 'stream', chunk: boundary, openIfEmpty: false } : undefined,
      });

      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'Checking first.' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'step-finish', payload: { stepResult: { isContinued: true } } },
          { type: 'text-delta', payload: { text: 'It is sunny.' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );

      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(2);
      expect(await drainStreamingPlan((posts[0] as Extract<Call, { kind: 'post' }>).arg)).toEqual([
        'Checking first.',
        boundary,
      ]);
      expect(await drainStreamingPlan((posts[1] as Extract<Call, { kind: 'post' }>).arg)).toEqual(['It is sunny.']);
    });

    it("static + toolDisplay fn returning { kind: 'stream' } flattens a renderable chunk to text", async () => {
      const recording = createRecording();
      const channels = new AgentChannels({
        adapters: {
          test: {
            adapter: recording.adapter,
            streaming: false,
            toolDisplay: event => {
              if (event.kind !== 'result') return undefined;
              return {
                kind: 'stream',
                chunk: {
                  type: 'task_update',
                  id: `tool-${event.toolName}`,
                  title: `Ran ${event.toolName}`,
                  status: 'complete',
                  details: String(event.result),
                },
                openIfEmpty: false,
              };
            },
          },
        },
      });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        recording.chatThread,
      );
      const posts = recording.calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect(posts[0]).toEqual({ kind: 'post', arg: 'Ran weather · complete\nsunny' });
    });

    it("static + toolDisplay fn returning { kind: 'stream' } with unrenderable chunk skips silently", async () => {
      const recording = createRecording();
      const channels = new AgentChannels({
        adapters: {
          test: {
            adapter: recording.adapter,
            streaming: false,
            toolDisplay: event => {
              if (event.kind !== 'result') return undefined;
              // task_update with no title/details has no fallback text → skip.
              return {
                kind: 'stream',
                // Cast: intentionally minimal chunk to exercise the
                // `chunkToFallbackMessage` null path in static mode.
                chunk: { type: 'task_update', id: 'x' } as any,
              };
            },
          },
        },
      });
      await drive(
        channels,
        [
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'finish', payload: {} },
        ],
        recording.chatThread,
      );
      const posts = recording.calls.filter(c => c.kind === 'post');
      const edits = recording.calls.filter(c => c.kind === 'editMessage');
      expect(posts).toHaveLength(0);
      expect(edits).toHaveLength(0);
    });

    it("streaming + toolDisplay: 'cards' uses close/post/reopen lifecycle", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: true, toolDisplay: 'cards' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'before ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'text-delta', payload: { text: 'after' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      // Cards rendering still produces a running card post + a result edit
      // even with streaming enabled — the streaming session is closed around
      // the cards and reopened for surrounding text.
      const edits = calls.filter(c => c.kind === 'editMessage');
      expect(edits.length).toBeGreaterThanOrEqual(1);
    });

    it("streaming + toolDisplay fn returning { kind: 'post' } closes session, posts, reopens", async () => {
      const recording = createRecording();
      const channels = new AgentChannels({
        adapters: {
          test: {
            adapter: recording.adapter,
            streaming: true,
            toolDisplay: event => {
              if (event.kind !== 'result') return undefined;
              return { kind: 'post', message: `🛠 ${event.toolName}=${String(event.result)}` };
            },
          },
        },
      });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'before ' } },
          {
            type: 'tool-call',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } },
          },
          {
            type: 'tool-result',
            payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' }, result: 'sunny' },
          },
          { type: 'text-delta', payload: { text: 'after' } },
          { type: 'finish', payload: {} },
        ],
        recording.chatThread,
      );
      const stringPosts = recording.calls.filter(
        c => c.kind === 'post' && typeof (c as Extract<Call, { kind: 'post' }>).arg === 'string',
      );
      expect(stringPosts).toHaveLength(1);
      expect((stringPosts[0] as Extract<Call, { kind: 'post' }>).arg).toBe('🛠 weather=sunny');
    });
  });

  describe('run boundary reset', () => {
    it('flushes pending text and discards tool tracking on finish', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'pending' } },
          { type: 'finish', payload: {} }, // no step-finish; finish must flush
          { type: 'text-delta', payload: { text: 'next run' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      expect(calls.filter(c => c.kind === 'post').map(c => (c as any).arg)).toEqual([
        { markdown: 'pending' },
        { markdown: 'next run' },
      ]);
    });

    it('posts a friendly error message on error chunks and resets state', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      // First run errors:
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'partial' } },
          { type: 'error', payload: { error: new Error('boom') } },
        ],
        chatThread,
      );
      // Recovery run (separate output-processor invocation):
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'recovery' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const postArgs = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      // Reply text posts as markdown; the error post stays a plain string.
      expect(postArgs).toEqual([{ markdown: 'partial' }, '❌ Error: boom', { markdown: 'recovery' }]);
    });

    it('flushes pending buffered text on abort by default', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'partial' } },
          { type: 'abort', payload: {} },
        ],
        chatThread,
      );
      const postArgs = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      expect(postArgs).toEqual([{ markdown: 'partial' }]);
    });

    it("flushes pending buffered text on abort when onAbort is 'flush'", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, onAbort: 'flush' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'partial' } },
          { type: 'abort', payload: {} },
        ],
        chatThread,
      );
      const postArgs = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      expect(postArgs).toEqual([{ markdown: 'partial' }]);
    });

    it("discards buffered text on abort when onAbort is 'discard'", async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false, onAbort: 'discard' });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'partial' } },
          { type: 'abort', payload: {} },
        ],
        chatThread,
      );
      const postArgs = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      expect(postArgs).toEqual([]);
    });
  });

  describe('tripwire', () => {
    it('posts the tripwire reason when retry=false', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'tripwire', payload: { reason: 'blocked by guard', processorId: 'safety' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      expect((posts[0] as Extract<Call, { kind: 'post' }>).arg).toBe('🛡️ Blocked by safety: blocked by guard');
    });

    it('skips tripwire posts when retry=true (agent will retry internally)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'tripwire', payload: { reason: 'too long', retry: true } },
          { type: 'text-delta', payload: { text: 'shorter take' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const postArgs = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      expect(postArgs).toEqual([{ markdown: 'shorter take' }]);
    });
  });

  describe('signal echo', () => {
    it('drops data-* chunks (echoed user-message / signal / system-reminder signals)', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'data-user-message', payload: { contents: 'hello' } },
          { type: 'data-signal', payload: { type: 'reactive', tagName: 'system-reminder', contents: 'noop' } },
          { type: 'text-delta', payload: { text: 'reply' } },
          { type: 'step-finish', payload: {} },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const postArgs = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      expect(postArgs).toEqual([{ markdown: 'reply' }]);
    });
  });

  describe('file chunks', () => {
    it('posts file attachments and decodes base64 payloads', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      const payloadStr = Buffer.from('hello-bytes').toString('base64');
      await drive(
        channels,
        [
          { type: 'file', payload: { data: payloadStr, mimeType: 'image/png' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const posts = calls.filter(c => c.kind === 'post');
      expect(posts).toHaveLength(1);
      const arg = (posts[0] as Extract<Call, { kind: 'post' }>).arg as any;
      expect(arg.files).toHaveLength(1);
      expect(arg.files[0].mimeType).toBe('image/png');
      expect(arg.files[0].filename).toBe('generated.png');
      expect((arg.files[0].data as Buffer).toString()).toBe('hello-bytes');
    });

    it('flushes pending text before posting a file', async () => {
      const { channels, calls, chatThread } = makeChannels({ streaming: false });
      await drive(
        channels,
        [
          { type: 'text-delta', payload: { text: 'here you go' } },
          { type: 'file', payload: { data: Buffer.from('x').toString('base64'), mimeType: 'image/png' } },
          { type: 'finish', payload: {} },
        ],
        chatThread,
      );
      const postArgs = calls.filter(c => c.kind === 'post').map(c => (c as any).arg);
      expect(postArgs[0]).toEqual({ markdown: 'here you go' });
      expect((postArgs[1] as any).files).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Fallback render-context resolution (no inbound requestContext)
// ---------------------------------------------------------------------------
//
// Runs that did NOT originate from a platform webhook (schedule fires, Studio,
// custom UI, user code) have no `CHAT_CHANNEL_RENDER_CONTEXT_KEY` on
// `requestContext`. When the processor is bound to its owning `AgentChannels`
// and the run's thread carries channel coordinates, it must reconstruct the
// render context from the thread and still broadcast.

const FALLBACK_THREAD_ID = 'mastra-thread-1';
const FALLBACK_EXTERNAL_ID = 'test:c1:t1';

async function makeFallbackChannels(
  threadMetadata?: Record<string, unknown> | null,
): Promise<ReturnType<typeof createRecording> & { channels: AgentChannels }> {
  const recording = createRecording();

  const channels = new AgentChannels({
    adapters: { test: { adapter: recording.adapter, streaming: false } as any },
  });

  const storage = new InMemoryStore();
  if (threadMetadata !== null) {
    const memory = await storage.getStore('memory');
    await memory!.saveThread({
      thread: {
        id: FALLBACK_THREAD_ID,
        resourceId: 'resource-1',
        title: 'channel thread',
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: threadMetadata ?? {
          channel_platform: 'test',
          channel_externalThreadId: FALLBACK_EXTERNAL_ID,
        },
      },
    });
  }

  // Bind a minimal agent that exposes the Mastra storage, and a Chat stub that
  // materializes the live Thread handle from the stored external id.
  (channels as any).agent = { getMastraInstance: () => ({ getStorage: () => storage }) };
  (channels as any).chat = {
    thread: (id: string) => {
      expect(id).toBe(FALLBACK_EXTERNAL_ID);
      return recording.chatThread;
    },
  };

  return { channels, ...recording };
}

async function driveFallback(
  channels: AgentChannels,
  chunks: any[],
  opts: { threadId?: string; requestContext?: Map<string, unknown> } = {},
) {
  const processor = new ChatChannelOutputProcessor(channels);
  const requestContext = opts.requestContext ?? new Map<string, unknown>();
  // The framework stashes the run's thread on `requestContext` under the
  // `MastraMemory` key; the processor reads its `threadId` from there.
  if (opts.threadId !== undefined && !requestContext.has('MastraMemory')) {
    requestContext.set('MastraMemory', { thread: { id: opts.threadId } });
  }
  const state: Record<string, unknown> = {};

  const effective = [...chunks, { type: 'step-finish', payload: { stepResult: { isContinued: false } } }];

  for (const chunk of effective) {
    await processor.processOutputStream({
      part: chunk,
      state,
      requestContext: { get: (key: string) => requestContext.get(key) } as any,
    } as any);
  }
}

describe('render driver failure', () => {
  beforeAll(async () => {
    await getChatModule();
  });

  it('does not leave the rejection unhandled before a terminal chunk arrives', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const { channels, chatThread } = makeChannels({ streaming: false, toolDisplay: 'cards' });
      chatThread.post = vi.fn().mockRejectedValue(new Error('invalid_auth'));

      const render = (channels as any)._buildRenderContext(chatThread, 'test');
      const processor = new ChatChannelOutputProcessor();
      const requestContext = new Map<string, unknown>();
      requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);
      const state: Record<string, unknown> = {};

      await processor.processOutputStream({
        part: { type: 'tool-call', payload: { toolCallId: 't1', toolName: 'weather', args: { city: 'NYC' } } },
        state,
        requestContext: { get: (key: string) => requestContext.get(key) } as any,
      } as any);

      await new Promise(resolve => setTimeout(resolve, 20));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('ChatChannelOutputProcessor fallback render context', () => {
  beforeAll(async () => {
    await getChatModule();
  });

  it('broadcasts on a channel-backed thread with no requestContext key', async () => {
    const { channels, calls } = await makeFallbackChannels();
    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'schedule says hi' } }], {
      threadId: FALLBACK_THREAD_ID,
    });

    const posts = calls.filter(c => c.kind === 'post');
    expect(posts).toEqual([{ kind: 'post', arg: { markdown: 'schedule says hi' } }]);
  });

  it('passes through when the thread has no channel metadata', async () => {
    const { channels, calls } = await makeFallbackChannels({ some: 'other-metadata' });
    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'no channel here' } }], {
      threadId: FALLBACK_THREAD_ID,
    });

    expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
  });

  it('passes through when channel metadata is present but not a string', async () => {
    // `thread.metadata` is persisted `unknown`; a truthy non-string value must
    // not slip past the guard into `chat.thread(...)`.
    const { channels, calls } = await makeFallbackChannels({
      channel_platform: 123,
      channel_externalThreadId: { nested: true },
    });
    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'bad metadata' } }], {
      threadId: FALLBACK_THREAD_ID,
    });

    expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
  });

  it('passes through when the thread does not exist in storage', async () => {
    const { channels, calls } = await makeFallbackChannels(null);
    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'orphan run' } }], {
      threadId: 'unknown-thread',
    });

    expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
  });

  it('passes through when no threadId is provided', async () => {
    const { channels, calls } = await makeFallbackChannels();
    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'threadless' } }], {});

    expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
  });

  it('warns once when a tool approval cannot be rendered because the run has no thread', async () => {
    const { channels, calls } = await makeFallbackChannels();
    const warn = vi.fn();
    channels.__setLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } as any);
    const approval = (toolCallId: string) => ({
      type: 'tool-call-approval',
      runId: 'run-1',
      payload: { toolCallId, toolName: 'deploy', args: {} },
    });
    await driveFallback(channels, [approval('call-1'), approval('call-2')], {});

    expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Tool approval not rendered: the run has no memory thread', {
      runId: 'run-1',
      toolCallId: 'call-1',
    });
  });

  it('does not warn about threadless text', async () => {
    const { channels } = await makeFallbackChannels();
    const warn = vi.fn();
    channels.__setLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } as any);
    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'threadless' } }], {});

    expect(warn).not.toHaveBeenCalled();
  });

  it('warns when a channel thread names a platform not configured on this instance', async () => {
    const { channels, calls } = await makeFallbackChannels({
      channel_platform: 'slack',
      channel_externalThreadId: FALLBACK_EXTERNAL_ID,
    });
    const warn = vi.fn();
    channels.__setLogger({ warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } as any);
    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'elsewhere' } }], {
      threadId: FALLBACK_THREAD_ID,
    });

    expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      '[slack] Cannot render to channel thread: platform adapter is not configured here',
      { platform: 'slack', threadId: FALLBACK_THREAD_ID },
    );
  });

  it('prefers the inbound requestContext render context over the fallback', async () => {
    const { channels, calls, chatThread } = await makeFallbackChannels();

    // Inbound fast path: a render context is already on requestContext. The
    // fallback must not run (and would post to the same chatThread anyway, so
    // assert it posts exactly once via the fast path).
    const render = (channels as any)._buildRenderContext(chatThread, 'test');
    const requestContext = new Map<string, unknown>();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);

    // Break the fallback so a single post proves the fast path was taken.
    (channels as any).chat = {
      thread: () => {
        throw new Error('fallback should not run when requestContext render exists');
      },
    };

    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'inbound message' } }], {
      threadId: FALLBACK_THREAD_ID,
      requestContext,
    });

    const posts = calls.filter(c => c.kind === 'post');
    expect(posts).toEqual([{ kind: 'post', arg: { markdown: 'inbound message' } }]);
  });

  it('rebuilds the render context when the requestContext entry is a serialized husk (#31310)', async () => {
    const { channels, calls, chatThread } = await makeFallbackChannels();

    // What a replica restores from a durable/evented snapshot: the live render
    // context round-tripped through JSON, so `wrapStream` and every other method
    // is gone. It must not be used as-is -- calling `husk.wrapStream` is the
    // `render.wrapStream is not a function` failure from the issue.
    const live = (channels as any)._buildRenderContext(chatThread, 'test');
    const husk = JSON.parse(JSON.stringify(live));
    expect(typeof husk.wrapStream).toBe('undefined');

    const requestContext = new Map<string, unknown>();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, husk);

    const rebuild = vi.spyOn(channels as any, 'buildRenderContextForThread');

    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'resumed on replica' } }], {
      threadId: FALLBACK_THREAD_ID,
      requestContext,
    });

    // The husk was rejected and the run rebuilt a working context from its thread.
    expect(rebuild).toHaveBeenCalledWith(FALLBACK_THREAD_ID, { requesterId: undefined });
    const posts = calls.filter(c => c.kind === 'post');
    expect(posts).toEqual([{ kind: 'post', arg: { markdown: 'resumed on replica' } }]);
  });

  it('keeps requester-only cards private on a replica that restored a durable snapshot', async () => {
    const { channels, calls, chatThread } = await makeFallbackChannels();
    (channels as any).adapterConfigs.test.toolDisplay = (event: any) =>
      event.kind === 'approval' ? { kind: 'post', message: 'PRIVATE approval', visibility: 'requester' } : undefined;
    const live = new RequestContext();
    setChannelRenderContext(live, (channels as any)._buildRenderContext(chatThread, 'test', { requesterId: 'U1' }));
    // What a durable step persists and another worker restores: the render context itself is dropped.
    const snapshot = JSON.parse(JSON.stringify(snapshotRequestContextEntries(live)));
    expect(snapshot[CHAT_CHANNEL_RENDER_CONTEXT_KEY]).toBeUndefined();
    const restored = restoreRequestContext(snapshot);
    const requestContext = new Map<string, unknown>(restored.entries() as Iterable<[string, unknown]>);

    await driveFallback(
      channels,
      [{ type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'refund', args: {} } }],
      { threadId: FALLBACK_THREAD_ID, requestContext },
    );

    expect(calls.filter(c => c.kind === 'post')).toEqual([]);
    expect(calls.filter(c => c.kind === 'postEphemeral').map(c => [(c as any).user, c.arg])).toEqual([
      ['U1', 'PRIVATE approval'],
    ]);
  });

  it('keeps requester-only cards private on a replica that restored a serialized husk', async () => {
    const { channels, calls, chatThread } = await makeFallbackChannels();
    (channels as any).adapterConfigs.test.toolDisplay = (event: any) =>
      event.kind === 'approval' ? { kind: 'post', message: 'PRIVATE approval', visibility: 'requester' } : undefined;
    const husk = JSON.parse(
      JSON.stringify((channels as any)._buildRenderContext(chatThread, 'test', { requesterId: 'U1' })),
    );
    const requestContext = new Map<string, unknown>([[CHAT_CHANNEL_RENDER_CONTEXT_KEY, husk]]);

    await driveFallback(
      channels,
      [{ type: 'tool-call-approval', payload: { toolCallId: 't1', toolName: 'refund', args: {} } }],
      { threadId: FALLBACK_THREAD_ID, requestContext },
    );

    expect(calls.filter(c => c.kind === 'post')).toEqual([]);
    expect(calls.filter(c => c.kind === 'postEphemeral').map(c => [(c as any).user, c.arg])).toEqual([
      ['U1', 'PRIVATE approval'],
    ]);
  });

  it('falls through to the non-channel path when a serialized husk has no thread to rebuild from (#31310)', async () => {
    const { channels, calls, chatThread } = await makeFallbackChannels();

    const live = (channels as any)._buildRenderContext(chatThread, 'test');
    const husk = JSON.parse(JSON.stringify(live));

    const requestContext = new Map<string, unknown>();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, husk);

    // No `MastraMemory` thread id and no live render: there is nothing to rebuild
    // from, so the run must answer into memory rather than call `husk.wrapStream`.
    await expect(
      driveFallback(channels, [{ type: 'text-delta', payload: { text: 'no thread to rebuild from' } }], {
        requestContext,
      }),
    ).resolves.toBeUndefined();
    expect(calls.filter(c => c.kind === 'post')).toHaveLength(0);
  });

  it('uses a live requestContext render context without rebuilding (#31310)', async () => {
    const { channels, calls, chatThread } = await makeFallbackChannels();

    const live = (channels as any)._buildRenderContext(chatThread, 'test');
    expect(typeof live.wrapStream).toBe('function');

    const requestContext = new Map<string, unknown>();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, live);

    const rebuild = vi.spyOn(channels as any, 'buildRenderContextForThread');

    await driveFallback(channels, [{ type: 'text-delta', payload: { text: 'live path' } }], {
      threadId: FALLBACK_THREAD_ID,
      requestContext,
    });

    expect(rebuild).not.toHaveBeenCalled();
    expect(calls.filter(c => c.kind === 'post')).toEqual([{ kind: 'post', arg: { markdown: 'live path' } }]);
  });
});

describe('running tool cards another process posted', () => {
  beforeAll(async () => {
    await getChatModule();
  });

  /** A state store processes share, as Redis is. Its first `failDeletes` deletes fail. */
  function sharedState(failDeletes = 0) {
    const values = new Map<string, unknown>();
    return {
      values,
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: unknown) => void values.set(key, value),
      delete: async (key: string) => {
        if (failDeletes-- > 0) throw new Error('cache unavailable');
        values.delete(key);
      },
    };
  }
  const toolCall = (runId: string) => ({
    type: 'tool-call',
    runId,
    payload: { toolCallId: 'call-1', toolName: 'deploy', args: {} },
  });
  // Each `drive` renders with a fresh driver, as another process would.
  for (const streaming of [false, true]) {
    const display = streaming ? 'streaming' : 'static';

    it(`a denial never deletes the card it answered, even when a shared entry still names it (${display})`, async () => {
      const { channels, adapter, chatThread } = makeChannels({ streaming });
      (channels as any).stateAdapter = sharedState(1);
      // This process turns its running card into the approval card but can't clear the shared entry.
      await drive(
        channels,
        [
          toolCall('run-1'),
          {
            type: 'tool-call-approval',
            runId: 'run-1',
            payload: { toolCallId: 'call-1', toolName: 'deploy', args: {} },
          },
        ],
        chatThread,
      );
      const card = (adapter.editMessage.mock.calls.at(-1) ?? [])[1] as string;
      expect(card).toBeTruthy();

      await drive(
        channels,
        [{ type: 'tool-output-denied', runId: 'run-1', payload: { toolCallId: 'call-1' } }],
        chatThread,
        {
          toolCallId: 'call-1',
          messageId: card,
        },
      );

      expect(adapter.deleteMessage).not.toHaveBeenCalled();
    });

    it(`a denial deletes a running card another process left (${display})`, async () => {
      const { channels, calls, adapter, chatThread } = makeChannels({ streaming });
      (channels as any).stateAdapter = sharedState();
      await drive(channels, [toolCall('run-1')], chatThread);
      expect(calls.filter(c => c.kind === 'post')).toHaveLength(1);

      await drive(
        channels,
        [{ type: 'tool-output-denied', runId: 'run-1', payload: { toolCallId: 'call-1' } }],
        chatThread,
        {
          toolCallId: 'call-1',
          messageId: 'm9',
        },
      );

      expect(adapter.deleteMessage).toHaveBeenCalledWith('test:c1:t1', 'm1');
      expect(adapter.deleteMessage).not.toHaveBeenCalledWith('test:c1:t1', 'm9');
    });

    it(`a run's outcome leaves alone a running card an earlier run posted under the same tool-call ID (${display})`, async () => {
      const { channels, calls, adapter, chatThread } = makeChannels({ streaming });
      (channels as any).stateAdapter = sharedState();
      // An aborted run posted this card and never settled it.
      await drive(channels, [toolCall('run-1')], chatThread);
      expect(calls.filter(c => c.kind === 'post')).toHaveLength(1);
      const editsBefore = calls.filter(c => c.kind === 'editMessage').length;

      await drive(
        channels,
        [
          {
            type: 'tool-result',
            runId: 'run-2',
            payload: { toolCallId: 'call-1', toolName: 'deploy', args: {}, result: { deployed: true } },
          },
        ],
        chatThread,
      );

      expect(
        calls
          .filter(c => c.kind === 'editMessage')
          .slice(editsBefore)
          .some(c => (c as any).messageId === 'm1'),
      ).toBe(false);
      expect(adapter.deleteMessage).not.toHaveBeenCalled();
    });
  }
});
