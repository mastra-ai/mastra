import type { Adapter, Thread } from 'chat';
import { z } from 'zod';

import type { IMastraLogger } from '../logger/logger';
import { parseMemoryRequestContext } from '../memory/types';
import type { ProcessOutputStreamArgs } from '../processors';
import type { RequestContext } from '../request-context';
import type { AgentChunkType, ChunkType } from '../stream/types';

import type { AgentChannels } from './agent-channels';
import { runStaticDriver } from './chat-driver-static';
import { runStreamingDriver } from './chat-driver-streaming';
import type { PendingApprovalRecord, RunningToolCards } from './stream-helpers';
import type { ChannelAdapterBaseConfig, ToolDisplay, ToolDisplayFn } from './types';

/**
 * Per-run render dependencies stashed onto `requestContext` by
 * `AgentChannels.processChatMessage` (and the slash-command / resume paths
 * once those migrate). The output processor reads this on the first chunk
 * and routes subsequent chunks through the resolved chat-SDK driver.
 *
 * Kept separate from `ChannelContext` (which is part of the public LLM
 * surface) so we don't leak runtime handles into prompts or persisted
 * provider metadata.
 *
 * @internal
 */
/** The requester a render context restored from a JSON snapshot still names. */
const restoredRequester = z.object({ requesterId: z.string().optional() });

export interface ChatChannelRenderContext {
  adapter: Adapter;
  chatThread: Thread;
  platform: string;
  streaming: { enabled: boolean; options?: { updateIntervalMs?: number } };
  toolDisplay: ToolDisplay;
  toolDisplayFn?: ToolDisplayFn;
  channelToolNames: Set<string>;
  logger?: IMastraLogger;
  onApprovalPosted: (toolCallId: string, record: PendingApprovalRecord) => void;
  getPendingApproval: (toolCallId: string) => PendingApprovalRecord | undefined;
  takePendingApproval: (toolCallId: string) => PendingApprovalRecord | undefined;
  /** Resolves once an Approve click's own edit of this card has landed, so the tool's outcome lands after it. */
  beforeCardOutcome?: (messageId: string) => Promise<void>;
  /** Lets the process rendering a tool call's outcome retire a running card another process posted. */
  runningToolCards?: RunningToolCards;
  wrapStream: (stream: AsyncIterable<AgentChunkType<any>>) => AsyncIterable<AgentChunkType<any>>;
  typingGate: { active: boolean };
  formatError?: ChannelAdapterBaseConfig['formatError'];
  /** Dialect for the final reply text. Absent means `'markdown'` (driver-level default). */
  textFormat?: 'markdown' | 'plain';
  /** `'hidden'` keeps reply text out of the channel. Absent means `'show'`. */
  textDisplay?: 'show' | 'hidden';
  /** Whether the agent gets the `render_card` tool on this adapter. */
  generativeUI?: boolean;
  /** Buffered-text behavior on abort. Absent means `'flush'` (driver-level default). */
  onAbort?: 'flush' | 'discard';
  /** Set on the run an Approve click resumes: the card, and who pressed Approve. */
  approvalContext?: { toolCallId: string; messageId: string; byUser?: string };
  /** Who started the run, when a person did; tool messages may go to them alone. */
  requesterId?: string;
}

/** Chunks that carry reply text, kept out of the channel by `textDisplay: 'hidden'`. */
const TEXT_CHUNK_TYPES: ReadonlySet<string> = new Set(['text-start', 'text-delta', 'text-end']);

/** Key the processor reads off `requestContext` to locate its render deps. */
export const CHAT_CHANNEL_RENDER_CONTEXT_KEY = '__mastra_chat_channel_render';

/**
 * Who started the run, as plain data beside the render context. Durable snapshots drop the render
 * context (it holds live handles), so a replica that restores the run reads the requester from here.
 */
export const CHAT_CHANNEL_REQUESTER_KEY = '__mastra_chat_channel_requester';

/** Stashes a run's render context, and its requester where a durable snapshot keeps it. */
export function setChannelRenderContext(requestContext: RequestContext, render: ChatChannelRenderContext): void {
  requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);
  if (render.requesterId) requestContext.set(CHAT_CHANNEL_REQUESTER_KEY, render.requesterId);
}

/**
 * Whether a `requestContext` entry is a live render context rather than the
 * method-less husk a JSON snapshot round-trip leaves behind (issue #31310).
 * `wrapStream` is the first method the session calls, so its presence is the
 * signal that the object is usable.
 *
 * Every reader that treats a stashed render context as a live object (the
 * output processor, `resolveChannelRenderContext`, `AgentChannels.resolveRunRender`
 * and the generative-UI processor) guards with this, so a husk on a replica's
 * restored `requestContext` always falls through to a rebuild from the thread.
 */
export function isUsableRenderContext(value: unknown): value is ChatChannelRenderContext {
  return (
    typeof value === 'object' && value !== null && typeof (value as ChatChannelRenderContext).wrapStream === 'function'
  );
}

interface ChunkQueue {
  iterable: AsyncIterable<AgentChunkType<any>>;
  push: (chunk: AgentChunkType<any>) => void;
  close: () => void;
}

/**
 * Single-producer / single-consumer async queue. The processor pushes chunks
 * synchronously from `processOutputStream`; the driver consumes them via the
 * async iterable. `close()` ends the iteration after pending items are drained.
 */
function createChunkQueue(): ChunkQueue {
  const buffer: AgentChunkType<any>[] = [];
  const waiters: Array<(result: IteratorResult<AgentChunkType<any>>) => void> = [];
  let closed = false;

  const push = (chunk: AgentChunkType<any>) => {
    if (closed) return;
    const waiter = waiters.shift();
    if (waiter) {
      waiter({ value: chunk, done: false });
    } else {
      buffer.push(chunk);
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()!({ value: undefined, done: true });
    }
  };

  const iterable: AsyncIterable<AgentChunkType<any>> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (buffer.length > 0) {
            return Promise.resolve({ value: buffer.shift()!, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined as any, done: true });
          }
          return new Promise<IteratorResult<AgentChunkType<any>>>(resolve => {
            waiters.push(resolve);
          });
        },
        return() {
          close();
          return Promise.resolve({ value: undefined as any, done: true });
        },
      };
    },
  };

  return { iterable, push, close };
}

interface RenderSession {
  queue: ChunkQueue;
  driverPromise: Promise<void>;
}

/**
 * Output processor that mirrors the agent's stream to the originating chat
 * platform (Slack/Discord/etc.) via the existing streaming/static drivers.
 *
 * On the first chunk of a run, the processor opens a render session: it spins
 * up an async queue, hands the queue's iterable to `runStreamingDriver` (or
 * `runStaticDriver`), and stores the session on the per-run `state` arg.
 * Subsequent chunks push into the queue and return immediately — the driver
 * pumps chunks to the platform in the background, never blocking the agent
 * loop.
 *
 * On `finish` / `error` chunks the queue is closed and the driver promise is
 * awaited so the run doesn't end (and a serverless invocation isn't allowed
 * to freeze) before the last `chat.update` lands.
 *
 * Render context is resolved in two ways, in order:
 *
 * 1. Fast path — `CHAT_CHANNEL_RENDER_CONTEXT_KEY` on `requestContext`, stashed
 *    by `AgentChannels` on inbound platform events (`processChatMessage`,
 *    approve/decline). This is the original webhook path and is unchanged.
 * 2. Fallback — when no render context is on `requestContext` (schedule fire,
 *    Studio, custom UI, user code) but the processor is bound to its owning
 *    `AgentChannels`, it reconstructs the render context from the run's
 *    `threadId` via `agentChannels.buildRenderContextForThread(threadId)`,
 *    which reads the thread's persisted channel coordinates. The `threadId` is
 *    taken from the memory context the framework stashes on `requestContext`
 *    under the `MastraMemory` key.
 *
 * Runs that resolve no render context at all — non-channel threads, or an
 * unbound processor with no `requestContext` key — pass through untouched.
 *
 * @internal
 */
export class ChatChannelOutputProcessor {
  readonly id = 'chat-channel-render';

  /** Need data-* chunks because some drivers (`hidden`/`grouped`) inspect them. */
  readonly processDataParts = true;

  /**
   * The owning `AgentChannels`, bound at construction. Enables the fallback
   * render-context reconstruction for runs without an inbound `requestContext`.
   * Optional so the processor can still be constructed standalone in tests.
   */
  #agentChannels?: AgentChannels;

  constructor(agentChannels?: AgentChannels) {
    this.#agentChannels = agentChannels;
  }

  async processOutputStream({
    part,
    state,
    requestContext,
  }: ProcessOutputStreamArgs): Promise<ChunkType | null | undefined> {
    const render = await this.#resolveRenderContext(state, requestContext);
    if (!render) {
      // A channel agent's approval that resolves no thread would otherwise vanish:
      // the run parks while the channel never shows a card.
      if (part.type === 'tool-call-approval' && this.#agentChannels && !state.renderDropLogged) {
        const threadId = parseMemoryRequestContext(requestContext)?.thread?.id;
        if (!threadId) {
          state.renderDropLogged = true;
          this.#agentChannels.logDroppedRender('Tool approval not rendered: the run has no memory thread', {
            runId: part.runId,
            toolCallId: (part as any).payload?.toolCallId,
          });
        }
      }
      return part;
    }

    let session = state.session as RenderSession | undefined;

    if (!session) {
      session = this.#openSession(render, requestContext);
      state.session = session;
    }

    // A click resumes the run with the card it answered. A stream of the run already open here kept the
    // render context it started with, and the card may have been posted by another process, so mark the
    // card for this stream or the tool's outcome never lands on it. Only a live render context names the
    // card: a plain value may have come from a request body, and would pick which message gets edited.
    const fromRequest = requestContext?.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY);
    const answered =
      (isUsableRenderContext(fromRequest) ? fromRequest.approvalContext : undefined) ?? render.approvalContext;
    if (answered) {
      const marked = (state.markedApprovals as Set<string> | undefined) ?? new Set<string>();
      state.markedApprovals = marked;
      if (!marked.has(answered.toolCallId)) {
        marked.add(answered.toolCallId);
        markAnsweredCard(render, answered);
      }
    }

    // Skip the approval card when no human decision is pending (e.g. the
    // controller auto-resolves the tool's policy). The chunk still flows on so
    // the run itself can resolve the approval.
    const renderPart =
      part.type !== 'tool-call-approval' ||
      !this.#agentChannels ||
      (await this.#agentChannels.shouldRenderToolApproval(requestContext, (part as any).payload?.toolName));
    if (renderPart) {
      session.queue.push(part as AgentChunkType<any>);
    }

    // Agents emit a `finish` chunk per LLM step, plus a `step-finish` per step
    // whose payload carries `isContinued`. Multi-step runs (e.g. tool calls or
    // model-continuation) keep streaming after each per-step `finish`, so we
    // must NOT close on `finish`. Close only on the terminal `step-finish`
    // (`isContinued === false`) or on `error`.
    const isTerminalStepFinish = part.type === 'step-finish' && (part as any).payload?.stepResult?.isContinued !== true;
    if (isTerminalStepFinish || part.type === 'error' || part.type === 'abort') {
      session.queue.close();
      try {
        await session.driverPromise;
      } catch (err) {
        render.logger?.error?.(`[${render.platform}] channel render driver failed`, { error: err });
      }
    }

    return part;
  }

  /**
   * Resolve the render context for this run, built once and cached on `state`.
   *
   * Fast path: the inbound `requestContext` key. Fallback: reconstruct from the
   * run's `threadId` via the bound `AgentChannels`. The `threadId` is read from
   * the memory context the framework stashes on `requestContext` under the
   * `MastraMemory` key (populated on every run that resolves a thread, including
   * schedule / signal-wake runs). The resolved value (or `null` for
   * non-channel runs) is cached on `state.render` so we don't reload thread
   * metadata on every chunk.
   */
  async #resolveRenderContext(
    state: Record<string, any>,
    requestContext: ProcessOutputStreamArgs['requestContext'],
  ): Promise<ChatChannelRenderContext | undefined> {
    if (state.render !== undefined) {
      return state.render as ChatChannelRenderContext | undefined;
    }

    const fromRequest = requestContext?.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY) as ChatChannelRenderContext | undefined;
    // A replica restores `requestContext` from a persisted snapshot, where JSON
    // has flattened the live render context into a husk: its data fields survive
    // but every method (`wrapStream`, `getPendingApproval`, ...) is gone. Using it
    // throws `render.wrapStream is not a function` on the first chunk. Accept the
    // entry only when it still carries the methods the session calls; otherwise
    // fall through and rebuild a working context from the run's thread.
    if (isUsableRenderContext(fromRequest)) {
      state.render = fromRequest;
      return fromRequest;
    }

    const threadId = parseMemoryRequestContext(requestContext)?.thread?.id;
    if (this.#agentChannels && threadId) {
      // A durable snapshot keeps the requester key; an in-process JSON copy keeps the husk's data.
      const requesterId =
        z.string().min(1).safeParse(requestContext?.get(CHAT_CHANNEL_REQUESTER_KEY)).data ??
        restoredRequester.safeParse(requestContext?.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY)).data?.requesterId;
      const rebuilt = await this.#agentChannels.buildRenderContextForThread(threadId, { requesterId });
      // Cache `null` too, so a non-channel thread isn't re-resolved per chunk.
      state.render = rebuilt ?? null;
      return rebuilt ?? undefined;
    }

    return undefined;
  }

  #openSession(
    render: ChatChannelRenderContext,
    requestContext: ProcessOutputStreamArgs['requestContext'],
  ): RenderSession {
    const queue = createChunkQueue();
    // Hidden text is dropped after the typing-status wrapper, so a run that is
    // only writing text still shows as typing.
    const typed = render.wrapStream(queue.iterable);
    const wrapped = render.textDisplay === 'hidden' ? withoutText(typed) : typed;

    const renderError = render.formatError;
    const formatError = renderError && ((error: Error) => renderError(error, { requestContext }));
    const driverPromise = (
      render.streaming.enabled
        ? runStreamingDriver({
            stream: wrapped,
            chatThread: render.chatThread,
            adapter: render.adapter,
            toolDisplay: render.toolDisplay as 'cards' | 'text' | 'timeline' | 'grouped' | 'hidden',
            toolDisplayFn: render.toolDisplayFn,
            streamingOptions: render.streaming.options,
            channelToolNames: render.channelToolNames,
            logger: render.logger,
            onApprovalPosted: render.onApprovalPosted,
            getPendingApproval: render.getPendingApproval,
            takePendingApproval: render.takePendingApproval,
            beforeCardOutcome: render.beforeCardOutcome,
            runningToolCards: render.runningToolCards,
            typingGate: render.typingGate,
            formatError,
            textFormat: render.textFormat,
            requesterId: render.requesterId,
          })
        : runStaticDriver({
            stream: wrapped,
            chatThread: render.chatThread,
            adapter: render.adapter,
            toolDisplay: render.toolDisplay as 'cards' | 'text' | 'hidden',
            toolDisplayFn: render.toolDisplayFn,
            channelToolNames: render.channelToolNames,
            logger: render.logger,
            onApprovalPosted: render.onApprovalPosted,
            getPendingApproval: render.getPendingApproval,
            takePendingApproval: render.takePendingApproval,
            beforeCardOutcome: render.beforeCardOutcome,
            runningToolCards: render.runningToolCards,
            formatError,
            textFormat: render.textFormat,
            onAbort: render.onAbort,
            requesterId: render.requesterId,
          })
    ).catch(err => {
      // Prevent unhandled rejection if the driver fails before a terminal chunk
      // reaches processOutputStream. The error is re-thrown when awaited at cleanup.
      render.logger?.error?.(`[${render.platform}] channel render driver failed early`, { error: err });
      throw err;
    });

    // Own an early rejection while preserving it for the cleanup await.
    driverPromise.catch(() => {});

    return { queue, driverPromise };
  }
}

async function* withoutText(stream: AsyncIterable<AgentChunkType<any>>): AsyncIterable<AgentChunkType<any>> {
  for await (const chunk of stream) {
    if (!TEXT_CHUNK_TYPES.has(chunk.type)) yield chunk;
  }
}

/** Record that `approval` answered its card, so the tool's result or error edits that card. */
function markAnsweredCard(
  render: ChatChannelRenderContext,
  approval: NonNullable<ChatChannelRenderContext['approvalContext']>,
) {
  const existing = render.getPendingApproval(approval.toolCallId);
  render.onApprovalPosted(approval.toolCallId, {
    ...existing,
    messageId: approval.messageId,
    approval: { byUser: approval.byUser },
    displayName: existing?.displayName ?? '',
    argsSummary: existing?.argsSummary ?? '',
    startedAt: existing?.startedAt ?? Date.now(),
  });
}
