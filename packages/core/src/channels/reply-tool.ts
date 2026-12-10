import type { SentMessage } from 'chat';
import { z } from 'zod';

import type { MessageList } from '../agent/message-list';
import type { IMastraLogger } from '../logger/logger';
import { endRunAfterStep } from '../loop/shared/tool-ended-run';
import { parseMemoryRequestContext } from '../memory/types';
import type { OutputResult, Processor, ProcessOutputResultArgs, ProcessOutputStreamArgs } from '../processors';
import type { RequestContext } from '../request-context';
import { toStandardSchema } from '../schema';
import type { MemoryStorage } from '../storage/domains/memory/base';
import { RunFenceConflictError } from '../storage/run-fencing';
import type { ChunkType } from '../stream';
import { createTool } from '../tools';
import { markApprovalExempt } from '../tools/toolchecks';
import type { ToolExecutionContext } from '../tools/types';
import { validateToolInput } from '../tools/validation';
import type { ChannelToolName } from './chat-tools';
import type { ChatChannelRenderContext } from './output-processor';
import { DEFAULT_LINK_LABEL, NEW_CHANNEL_THREAD_KEY } from './thread-link-processor';
import type { ChannelThreadLinkProcessorOptions } from './thread-link-processor';

export const REPLY_TOOL_NAME = 'reply_in_thread';

/**
 * Whether a reply from this request context carries the session link: `claimed`
 * while it is posting, `posted` once it landed; a failed post hands it back to
 * the next reply. Decides the link only when the call can't be recorded on the
 * run's memory thread. Otherwise `LINK_KEY` in thread metadata does, since each
 * process, and each tool rebuild, has its own request context.
 */
const LINKED_KEY = 'mastra__channelReplyLinked';
type LinkState = 'claimed' | 'posted' | undefined;

const replyInput = z
  .object({
    text: z.string().trim().min(1).max(12_000).describe('The message to post, in markdown.'),
    final: z
      .boolean()
      .optional()
      .describe(
        'True when your turn is done once this posts: your answer, the outcome, or a question you need answered first. Leave it out for a note that you are starting or a progress update while you keep working.',
      ),
  })
  .strict();

type RenderResolver = (requestContext: RequestContext) => Promise<ChatChannelRenderContext | undefined>;

/**
 * The only way a channel run speaks in reply mode, where the adapter hides reply
 * text. Posting becomes a choice the agent makes, so it stops narrating each
 * step into the thread and can say nothing on purpose.
 */
export interface ChannelReplyOptions {
  /** Finds the chat thread to post to: the run's own, or the one its thread is linked to. */
  resolveRender: RenderResolver;
  /** Link to the thread in the host's web UI, appended to the first reply of a new channel thread. */
  link?: ChannelThreadLinkProcessorOptions;
  /**
   * Set to the adapter's `streaming`. With it on, `reply_in_thread` posts without asking for
   * approval, because a streamed reply already shows in the thread while it is written.
   */
  streaming?: boolean;
}

/**
 * The `reply_in_thread` tool. Reply mode adds it to a model step by itself; register
 * it on the agent too when tool steps can run on another process (evented runs on
 * several servers), so that process can rebuild it. Reply mode then uses the agent's.
 * With reply text shown, reply mode leaves it out of the step, since the text already posts.
 */
export function createChannelReplyTool(requestContext: RequestContext, options: ChannelReplyOptions) {
  const { resolveRender } = options;
  const tools = {
    [REPLY_TOOL_NAME]: createTool({
      id: REPLY_TOOL_NAME,
      description:
        'Post a message in this chat thread. Use it for anything the people there should see: a short note that you are starting a longer job, a question you need answered, and the outcome when you finish. Set `final` on the message that ends your turn; nothing more is posted after it. Post when you have something new; do not repeat yourself or post that nothing changed. If a turn on this thread ends with plain text and no final post, that text is posted for you. To stay quiet, do not call it and end your turn with an empty message.',
      inputSchema: replyInput,
      execute: async (input, context) => {
        // Built before the claim, which takes the link in the same update. A callback that
        // throws fails the call only once the claim shows it is new: a retry of a call that
        // already posted is still skipped.
        let url: string | undefined;
        let linkError: unknown;
        try {
          url = sessionLink(requestContext, options.link);
        } catch (error) {
          linkError = error;
        }
        // A tool step can run again after its post went out: its worker died, or the
        // step was retried, before the result was saved. Claim the call first so the
        // retry, here or on another process, doesn't post the reply a second time.
        const claim = await claimReply(context, url);
        if (linkError && claim !== 'taken') {
          await claim?.release();
          throw linkError;
        }
        // A final reply is the answer: once it is out, the run doesn't call the model again. Only
        // in a run the thread started; one from outside it (a web prompt on a linked thread)
        // still answers where it came from.
        const answered = () => {
          const runContext = context?.requestContext ?? requestContext;
          if (input.final && runContext.get('channel')) endRunAfterStep(runContext);
          return { posted: true };
        };
        const toolCallId = context?.agent?.toolCallId;
        const streamed = toolCallId ? replyStreams(requestContext).get(toolCallId) : undefined;
        if (toolCallId) replyStreams(requestContext).delete(toolCallId);
        if (claim === 'taken') {
          // Not a warning: this is also how the tool sees every streamed reply that
          // ChannelReplyStreamProcessor already finished in the model step.
          context?.mastra
            ?.getLogger()
            ?.debug('[channels] skipped a reply_in_thread call that an earlier attempt already claimed', {
              runId: context.agent?.runId,
              toolCallId,
            });
          await streamed?.discard();
          return answered();
        }
        let link: string | undefined;
        try {
          link = claim ? (claim.linked ? url : undefined) : claimLinkInContext(requestContext, url);
          if (link) requestContext.set(LINKED_KEY, 'claimed' satisfies LinkState);
          const suffix = link ? `\n\n[${options.link?.label ?? DEFAULT_LINK_LABEL}](${link})` : '';
          // ChannelReplyStreamProcessor may already be streaming this call's text
          // into the thread; finish that post rather than posting it again.
          if (!streamed || !(await streamed.finish(input.text, suffix))) {
            const render = await resolveRender(requestContext);
            if (!render) throw new Error('This session is no longer linked to a chat thread.');
            await render.chatThread.post({ markdown: `${input.text}${suffix}` });
          }
        } catch (error) {
          if (link) requestContext.set(LINKED_KEY, undefined satisfies LinkState);
          await claim?.release();
          throw error;
        }
        if (link) requestContext.set(LINKED_KEY, 'posted' satisfies LinkState);
        return answered();
      },
    }),
  };
  // A streamed reply shows while the model writes it, so it can't wait for approval. Only a tool
  // with this mark is finished in the model step.
  if (options.streaming) markApprovalExempt(tools[REPLY_TOOL_NAME]);
  return tools;
}

/** Thread metadata: the `reply_in_thread` calls that already posted (or started to), newest last. */
const REPLIES_KEY = 'mastra__channelReplies';
/**
 * Thread metadata: the call whose reply carries the session link. Kept for the
 * thread's life, as a thread is new once; outside `REPLIES_KEY`, which drops old calls.
 */
const LINK_KEY = 'mastra__channelThreadLinked';
/** Thread metadata: when the current run's silence started (run start, last reply, or last reminder). */
export const REPLY_CLOCK_KEY = 'mastra__channelReplyClock';
export type ReplyClock = { runId: string; quietSince: number };
const KEPT_REPLIES = 100;
const RELEASE_ATTEMPTS = 3;

/**
 * Drops a finished run's claims so they don't pile up in thread metadata. Its tool
 * steps can't run again once the run is over. Claims are keyed by run, but the run
 * id isn't available here, so this matches the run's call ids.
 */
async function releaseRunReplies(
  memoryStore: MemoryStorage,
  requestContext: RequestContext,
  steps: OutputResult['steps'],
): Promise<void> {
  const memory = parseMemoryRequestContext(requestContext);
  const threadId = memory?.thread?.id;
  if (!threadId) return;
  const ids = new Set<string>();
  for (const step of steps) {
    for (const part of step.content ?? []) {
      if (part.type === 'tool-call' && part.toolName === REPLY_TOOL_NAME) ids.add(part.toolCallId);
    }
  }
  if (!ids.size) return;
  const ours = (key: string) => ids.has(key.slice(key.indexOf(':') + 1));
  await memoryStore.updateThreadMetadata({
    id: threadId,
    resourceId: memory?.resourceId,
    update: latest => {
      const keys = Array.isArray(latest.metadata?.[REPLIES_KEY]) ? (latest.metadata[REPLIES_KEY] as string[]) : [];
      return keys.some(ours) ? { [REPLIES_KEY]: keys.filter(key => !ours(key)) } : undefined;
    },
  });
}

/**
 * Records this call on the run's memory thread, atomically where the store is
 * transactional. Resolves `taken` when an earlier attempt of the same call got
 * there first; that attempt posted, or died while posting, so this one skips:
 * a lost reply is rarer here than a duplicate. Without a memory thread there is
 * nothing to record in and the call always posts.
 *
 * With a session `url`, the same update takes the thread's link for this call
 * unless another call holds it, so a thread gets one link across processes where
 * the store updates metadata atomically (Postgres, LibSQL).
 */
async function claimReply(
  context: ToolExecutionContext | undefined,
  url: string | undefined,
): Promise<'taken' | { linked: boolean; release(): Promise<void> } | undefined> {
  const { toolCallId, threadId, resourceId, runId } = context?.agent ?? {};
  const memoryStore = threadId && toolCallId ? await context?.mastra?.getStorage()?.getStore('memory') : undefined;
  if (!memoryStore || !threadId) return undefined;
  return recordReply({ runId, toolCallId, threadId, resourceId }, memoryStore, context?.mastra?.getLogger(), url);
}

type ReplyClaim = Awaited<ReturnType<typeof claimReply>>;

interface ReplyCall {
  runId?: string;
  toolCallId?: string;
  threadId: string;
  resourceId?: string;
}

/** The claim behind `claimReply`, for a caller that already has the call's ids and store. */
async function recordReply(
  { runId, toolCallId, threadId, resourceId }: ReplyCall,
  memoryStore: MemoryStorage,
  logger: IMastraLogger | undefined,
  url: string | undefined,
): Promise<ReplyClaim> {
  const key = `${runId ?? ''}:${toolCallId}`;
  const claimed = (metadata: Record<string, unknown> | undefined) =>
    Array.isArray(metadata?.[REPLIES_KEY]) ? (metadata[REPLIES_KEY] as string[]) : [];
  let taken = false;
  let linked = false;
  let clock: ReplyClock | undefined;
  let previousClock: ReplyClock | undefined;
  try {
    const thread = await memoryStore.updateThreadMetadata({
      id: threadId,
      resourceId,
      update: latest => {
        // Set on every call: LibSQL runs this again when it retries the transaction.
        const keys = claimed(latest.metadata);
        taken = keys.includes(key);
        linked = !taken && !!url && !latest.metadata?.[LINK_KEY];
        if (taken) return undefined;
        clock = runId ? { runId, quietSince: Date.now() } : undefined;
        previousClock = latest.metadata?.[REPLY_CLOCK_KEY] as ReplyClock | undefined;
        return {
          [REPLIES_KEY]: [...keys, key].slice(-KEPT_REPLIES),
          ...(linked ? { [LINK_KEY]: key } : {}),
          // Restarts the reply reminder on every process of the run.
          ...(clock ? { [REPLY_CLOCK_KEY]: clock } : {}),
        };
      },
    });
    if (!thread) return undefined;
  } catch (error) {
    // A fenced-out worker no longer owns the run; another one does and will post.
    if (error instanceof RunFenceConflictError) throw error;
    logger?.warn('[channels] could not record a reply; posting it unrecorded', { error });
    return undefined;
  }
  if (taken) return 'taken';
  // A failed post is no reply, so the reminder's clock goes back to where it was. Only while it
  // is still the one this claim wrote: a later reply or reminder moved it on, and that stays.
  // Without an earlier clock of this run the claim's stays, as a reminder that never started
  // this run's clock has nothing to go back to.
  const restoreClock = (metadata: Record<string, unknown> | undefined) => {
    const stored = metadata?.[REPLY_CLOCK_KEY] as Partial<ReplyClock> | undefined;
    return (
      !!clock &&
      previousClock?.runId === clock.runId &&
      stored?.runId === clock.runId &&
      stored.quietSince === clock.quietSince
    );
  };
  return {
    linked,
    // The post failed, so a retry should post, and the next reply carry the link.
    // A claim left behind would skip that retry.
    release: async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          await memoryStore.updateThreadMetadata({
            id: threadId,
            resourceId,
            update: latest => ({
              [REPLIES_KEY]: claimed(latest.metadata).filter(k => k !== key),
              // Only while it is still ours: another writer may have replaced it since.
              ...(linked && latest.metadata?.[LINK_KEY] === key ? { [LINK_KEY]: undefined } : {}),
              ...(restoreClock(latest.metadata) ? { [REPLY_CLOCK_KEY]: previousClock } : {}),
            }),
          });
          return;
        } catch (error) {
          if (attempt < RELEASE_ATTEMPTS) continue;
          logger?.error('[channels] could not release a failed reply; a retry of this call will skip it', {
            key,
            error,
          });
          return;
        }
      }
    },
  };
}

/**
 * The session link the first reply of a new session ends with, unless a reply
 * from this request context already posted it. Still built while one is posting
 * with it: that reply may fail and hand the link back before this one claims.
 * With reply text hidden, the session-link processor's text delta never reaches
 * the thread, so the tool carries the link instead.
 */
function sessionLink(
  requestContext: RequestContext,
  link: ChannelThreadLinkProcessorOptions | undefined,
  memoryIds?: { threadId: string; resourceId?: string },
): string | undefined {
  if (!link || !requestContext.get(NEW_CHANNEL_THREAD_KEY) || requestContext.get(LINKED_KEY) === 'posted') {
    return undefined;
  }
  const memory = parseMemoryRequestContext(requestContext);
  const { threadId, resourceId } = memoryIds ?? { threadId: memory?.thread?.id, resourceId: memory?.resourceId };
  return link.link({ requestContext, threadId, resourceId }) || undefined;
}

/** Takes the link for this reply when there is no thread to record it in: once per request context. */
function claimLinkInContext(requestContext: RequestContext, url: string | undefined): string | undefined {
  // Checked again after the claim's await: an overlapping reply may have taken it meanwhile.
  return url && !(requestContext.get(LINKED_KEY) as LinkState) ? url : undefined;
}

/** Live posts of `reply_in_thread` calls whose text is still streaming in, by tool call id. */
const STREAMS_KEY = 'mastra__channelReplyStreams';

/**
 * Set by reply mode on each model step: whether the step's `reply_in_thread` is the agent's own,
 * which every process can rebuild, rather than reply mode's copy for this step.
 */
export const AGENT_REPLY_TOOL_KEY = 'mastra__channelAgentReplyTool';

interface ReplyStream {
  /** Show the text decoded from the args so far. */
  update(text: string): void;
  /** End the post with the validated text. Resolves false if the post failed. */
  finish(text: string, suffix: string): Promise<boolean>;
  /** End the post with whatever has been shown, for a call that never ran. */
  close(): Promise<boolean>;
  /** End the post and delete it: a preview of a reply that failed or was posted by another process. */
  discard(): Promise<void>;
}

function replyStreams(requestContext: RequestContext): Map<string, ReplyStream> {
  const stored = requestContext.get(STREAMS_KEY);
  // A request context rebuilt on another process carries this Map serialized as `{}`.
  if (stored instanceof Map) return stored as Map<string, ReplyStream>;
  const streams = new Map<string, ReplyStream>();
  requestContext.set(STREAMS_KEY, streams);
  return streams;
}

/**
 * One streamed post, opened on the first visible text so an abandoned
 * call never leaves an empty message behind.
 */
function openReplyStream({ chatThread, logger }: ChatChannelRenderContext): ReplyStream {
  const queue: string[] = [];
  let sent = '';
  let closed = false;
  let wake: (() => void) | undefined;
  let posted: Promise<SentMessage | undefined> | undefined;

  async function* chunks(): AsyncGenerator<string> {
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (closed) return;
      await new Promise<void>(resolve => (wake = resolve));
    }
  }
  const push = (text: string) => {
    if (!text) return;
    queue.push(text);
    posted ??= chatThread.post(chunks()).then(
      message => message,
      error => {
        logger?.warn('[channels] streamed reply failed; posting it whole', { error });
        return undefined;
      },
    );
    wake?.();
  };

  const end = async () => {
    closed = true;
    wake?.();
    return posted;
  };

  return {
    update(text) {
      const visible = text.trimStart();
      if (!visible.startsWith(sent)) return;
      push(visible.slice(sent.length));
      sent = visible;
    },
    async finish(text, suffix) {
      if (text.startsWith(sent)) push(text.slice(sent.length));
      if (!posted) return false;
      push(suffix);
      return !!(await end());
    },
    async close() {
      return !!(await end());
    },
    async discard() {
      const message = await end();
      try {
        await message?.delete();
      } catch (error) {
        logger?.warn('[channels] could not delete a streamed reply preview', { error });
      }
    },
  };
}

/** A streamed reply the model step finishes itself, and where its call is recorded. */
interface FinishingReply {
  stream: ReplyStream;
  runId: string;
  threadId: string;
  resourceId?: string;
  memoryStore: MemoryStorage;
  link?: ChannelThreadLinkProcessorOptions;
  logger?: IMastraLogger;
}

/**
 * Streams a `reply_in_thread` call's `text` into the thread while the model is
 * still writing it, so a long reply appears as it is written instead of all at
 * once when the call completes. When the call can be recorded on the run's memory
 * thread, this finishes the post once the model has written the call, and the tool,
 * on whichever process runs it, finds the call recorded and posts nothing. Otherwise
 * the tool finishes the post with the validated text. Runs whose adapter doesn't
 * stream, or that show reply text, are left alone.
 */
export class ChannelReplyStreamProcessor implements Processor {
  readonly id = 'channel-reply-stream';
  readonly #resolveRender: RenderResolver;
  readonly #postsUnsentAnswer: (requestContext: RequestContext) => boolean;
  readonly #memoryStore: () => Promise<MemoryStorage | undefined>;
  readonly #link: (platform: string) => ChannelThreadLinkProcessorOptions | undefined;

  /**
   * @param postsUnsentAnswer Whether a run that ends without replying gets its
   * final text posted: only runs that came in on a channel whose adapter uses `replyMode`.
   * @param memoryStore Where `reply_in_thread` records its calls, cleared when the run ends.
   * @param link The session link the reply tool on this platform ends a new thread's first reply with.
   */
  constructor(
    resolveRender: RenderResolver,
    postsUnsentAnswer: (requestContext: RequestContext) => boolean = () => false,
    memoryStore: () => Promise<MemoryStorage | undefined> = async () => undefined,
    link: (platform: string) => ChannelThreadLinkProcessorOptions | undefined = () => undefined,
  ) {
    this.#resolveRender = resolveRender;
    this.#postsUnsentAnswer = postsUnsentAnswer;
    this.#memoryStore = memoryStore;
    this.#link = link;
  }

  async processOutputStream({
    part,
    state,
    requestContext,
    messageList,
    abortSignal,
    agent,
  }: ProcessOutputStreamArgs): Promise<ChunkType> {
    if (!requestContext) return part;
    const args = (state.args ??= {}) as Record<string, string>;
    const called = (state.called ??= {}) as Record<string, true>;
    const finishing = (state.finishing ??= {}) as Record<string, FinishingReply>;
    if (part.type === 'tool-call-input-streaming-start' && part.payload.toolName === REPLY_TOOL_NAME) {
      // Resolve the thread the same way the tool does, so a run started from
      // the web UI or woken by a signal streams too, not only a channel-started one.
      const render = await this.#resolveRender(requestContext);
      // A static adapter (`streaming: false`) posts each reply whole, so the tool does too.
      if (render?.textDisplay !== 'hidden' || !render.streaming?.enabled) return part;
      // With tool authorization (FGA) the tool step checks `tools:execute` before it posts, so the
      // reply's text must not show in the thread before then: the tool posts it whole. A run whose
      // Mastra can't be reached may have it too, so it gets no preview either.
      const mastra = agent?.getMastraInstance();
      if (!mastra || mastra.getServer()?.fga) return part;
      args[part.payload.toolCallId] = '';
      const stream = openReplyStream(render);
      let recorded: Omit<FinishingReply, 'stream'> | undefined;
      try {
        recorded = await this.#recordedHere(part.runId, requestContext, messageList, render);
      } catch (error) {
        // A throw here would fail the whole model step; the tool can still finish this post.
        render.logger?.warn('[channels] could not decide where to record a streamed reply; leaving it to the tool', {
          error,
        });
      }
      if (recorded) finishing[part.payload.toolCallId] = { stream, ...recorded };
      else replyStreams(requestContext).set(part.payload.toolCallId, stream);
    } else if (part.type === 'tool-call-delta' && part.payload.toolCallId in args) {
      const json = (args[part.payload.toolCallId] += part.payload.argsTextDelta);
      const text = partialStringField(json, 'text');
      const stream =
        finishing[part.payload.toolCallId]?.stream ?? replyStreams(requestContext).get(part.payload.toolCallId);
      if (text !== undefined) stream?.update(text);
    } else if (part.type === 'tool-call' && part.payload.toolCallId in finishing) {
      const reply = finishing[part.payload.toolCallId]!;
      try {
        await finishReply(reply, part.payload.toolCallId, part.payload.args, requestContext, abortSignal);
      } finally {
        delete args[part.payload.toolCallId];
        delete finishing[part.payload.toolCallId];
      }
    } else if ((part.type === 'tool-error' || part.type === 'tool-result') && part.payload.toolCallId in args) {
      // A tool that finished this post took it out of the run's streams. One still here is a
      // preview: its call failed, or ran on another process, which posted the reply whole.
      // One this step meant to finish never got its tool-call chunk, so nothing recorded it.
      const unfinished = finishing[part.payload.toolCallId];
      delete args[part.payload.toolCallId];
      delete called[part.payload.toolCallId];
      delete finishing[part.payload.toolCallId];
      if (unfinished) await unfinished.stream.discard();
      else await discardStream(requestContext, part.payload.toolCallId);
    } else if (part.type === 'tool-call' && part.payload.toolCallId in args) {
      called[part.payload.toolCallId] = true;
    } else if (part.type === 'step-finish') {
      // A durable tool step runs its result through the output processors on the process
      // that ran it, so a call that ran on another process never reaches the branch above.
      // By the step's end its reply was posted, or failed, there; what is left is a preview.
      // On one process the tool has already taken its stream out of the run's streams.
      for (const toolCallId of Object.keys(called)) {
        delete args[toolCallId];
        delete called[toolCallId];
        await discardStream(requestContext, toolCallId);
      }
    } else if (RUN_END.has(part.type)) {
      // A call the model finished writing ran, or is held, elsewhere: its post is a preview.
      // One it never finished will not run, so its post keeps the text shown so far.
      for (const toolCallId of Object.keys(args)) {
        if (called[toolCallId]) await discardStream(requestContext, toolCallId);
        else if (finishing[toolCallId]) await finishing[toolCallId].stream.close();
        else await closeStream(requestContext, toolCallId);
      }
      state.args = {};
      state.called = {};
      state.finishing = {};
    }
    return part;
  }

  /**
   * Where to record a reply call this step finishes itself, or undefined to leave its post to
   * the tool. Only for the agent's own tool: reply mode's copy exists only on this process, so
   * another process fails the call, and each retry of it would post the reply again.
   */
  async #recordedHere(
    runId: string | undefined,
    requestContext: RequestContext,
    messageList: MessageList | undefined,
    render: ChatChannelRenderContext,
  ): Promise<Omit<FinishingReply, 'stream'> | undefined> {
    if (requestContext.get(AGENT_REPLY_TOOL_KEY) !== true || !runId) return undefined;
    const memoryStore = await this.#memoryStore().catch(() => undefined);
    if (!memoryStore) return undefined;
    const memory = parseMemoryRequestContext(requestContext);
    // A durable model step doesn't restore the run's memory on its request context; its message
    // list has the thread. The tool records under the same ids, which come from the run's state.
    const { threadId, resourceId } = memory?.thread?.id
      ? { threadId: memory.thread.id, resourceId: memory.resourceId }
      : (messageList?.serialize().memoryInfo ?? {});
    if (!threadId) return undefined;
    return { runId, threadId, resourceId, memoryStore, link: this.#link(render.platform), logger: render.logger };
  }

  /**
   * Models sometimes end a turn with a plain-text answer instead of posting it
   * with `reply_in_thread`, so the thread never hears back. Once a run has
   * finished, post that text unless the run posted a reply to the thread, or
   * already posted that same text into the thread with `postMessage`.
   *
   * Decided once per run from the run's steps, on the process that finishes it.
   * The chunks are no basis: on the evented engine the answer's text and the
   * run's finish reach different processes (COR-1694).
   */
  async processOutputResult({ messageList, result, requestContext }: ProcessOutputResultArgs) {
    if (!requestContext) return messageList;
    if (result.finishReason !== 'suspended') {
      try {
        const memoryStore = await this.#memoryStore();
        if (memoryStore) await releaseRunReplies(memoryStore, requestContext, result.steps);
      } catch (error) {
        (await this.#resolveRender(requestContext))?.logger?.warn('[channels] could not clear recorded replies', {
          error,
        });
      }
    }
    if (NOT_ANSWERED.has(result.finishReason)) return messageList;
    const { text, replies, posts } = runEnding(result.steps);
    if (!text || !this.#postsUnsentAnswer(requestContext)) return messageList;
    const render = await this.#resolveRender(requestContext);
    if (render?.textDisplay !== 'hidden') return messageList;
    if (replies.includes(text)) return messageList;
    if (posts.some(post => post.threadId === render.chatThread.id && post.text === text)) return messageList;
    try {
      await render.chatThread.post({ markdown: text });
    } catch (error) {
      render.logger?.warn('[channels] could not post the unsent answer', { error });
    }
    return messageList;
  }
}

const EMPTY_MESSAGE = '<empty_message>';

/** The channel tool a model falls back to for posting when `reply_in_thread` fails. */
const POST_TOOL_NAME: ChannelToolName = 'postMessage';

/**
 * Ways a run ends without an answer to post. A suspended run posts when it finishes. A cancelled run ends with
 * `abort` on the durable engines and `aborted` on the plain agent.
 */
const NOT_ANSWERED = new Set(['error', 'abort', 'aborted', 'tripwire', 'suspended']);

/**
 * The text a run ended its turn with, if it ended on text, what `reply_in_thread` posted, and what
 * `postMessage` posted into which threads. Only a call whose result says it posted
 * counts. A call the tool refused records an error result, and one whose post failed
 * records a tool error.
 */
function runEnding(steps: OutputResult['steps']): {
  text?: string;
  replies: string[];
  posts: { threadId: string; text?: string }[];
} {
  const sent = new Map<string, string | undefined>();
  const replyTexts = new Map<string, string | undefined>();
  const replies: string[] = [];
  const posts: { threadId: string; text?: string }[] = [];
  let ending = '';
  for (const step of steps) {
    ending = '';
    for (const part of step.content ?? []) {
      if (part.type === 'text') {
        ending += part.text;
      } else if (part.type === 'tool-call') {
        ending = '';
        if (part.toolName === POST_TOOL_NAME) sent.set(part.toolCallId, postedText(part.input));
        else if (part.toolName === REPLY_TOOL_NAME) replyTexts.set(part.toolCallId, replyText(part.input));
      } else if (part.type === 'tool-result') {
        const { type, value } = (part.output ?? {}) as {
          type?: unknown;
          value?: { posted?: unknown; threadId?: unknown };
        };
        // The result as the model saw it, `{ type: 'json', value }` on every engine.
        if (type !== 'json') continue;
        if (part.toolName === REPLY_TOOL_NAME && value?.posted === true) {
          const text = replyTexts.get(part.toolCallId);
          if (text) replies.push(text);
        } else if (part.toolName === POST_TOOL_NAME && typeof value?.threadId === 'string') {
          posts.push({ threadId: value.threadId, text: sent.get(part.toolCallId) });
        }
      }
    }
  }
  // A last step that called tools didn't end the turn: something stopped the run there, such as a
  // final reply. Its text isn't an answer, and the step may not record the reply when text follows it.
  const text = steps.at(-1)?.finishReason === 'tool-calls' ? '' : ending.trim();
  return { text: text && text !== EMPTY_MESSAGE ? text : undefined, replies, posts };
}

/** The text a `reply_in_thread` call posted. */
function replyText(input: unknown): string | undefined {
  const text = (input as { text?: unknown } | undefined)?.text;
  return typeof text === 'string' ? text.trim() : undefined;
}

/** The text a `postMessage` call sent: a plain string, `{ markdown }` or `{ raw }`. */
function postedText(input: unknown): string | undefined {
  const message = (input as { message?: unknown } | undefined)?.message;
  if (typeof message === 'string') return message.trim();
  const { markdown, raw } = (message ?? {}) as { markdown?: unknown; raw?: unknown };
  const body = typeof markdown === 'string' ? markdown : raw;
  return typeof body === 'string' ? body.trim() : undefined;
}

/** Chunks after which no `reply_in_thread` call of this run will still execute. */
const RUN_END = new Set<string>(['finish', 'abort', 'error', 'tripwire']);

/**
 * Ends a streamed post whose call will never reach `execute`, keeping the text
 * shown so far, so the platform isn't left with a message that never finishes.
 */
async function closeStream(requestContext: RequestContext, toolCallId: string): Promise<void> {
  const streams = replyStreams(requestContext);
  const stream = streams.get(toolCallId);
  if (!stream) return;
  streams.delete(toolCallId);
  await stream.close();
}

/** Deletes a streamed post that is only a preview of a reply posted, or failed, elsewhere. */
async function discardStream(requestContext: RequestContext, toolCallId: string): Promise<void> {
  const streams = replyStreams(requestContext);
  const stream = streams.get(toolCallId);
  streams.delete(toolCallId);
  await stream?.discard();
}

/**
 * Finishes a streamed reply once the model has written its call, and records the call so its
 * tool step posts nothing, on any process. A post this can't stand behind is deleted, and the
 * tool decides: it rejects bad arguments, skips a call an earlier attempt owns, and posts a
 * reply it finds unrecorded.
 */
async function finishReply(
  reply: FinishingReply,
  toolCallId: string,
  args: unknown,
  requestContext: RequestContext,
  abortSignal: AbortSignal | undefined,
): Promise<void> {
  let claim: ReplyClaim;
  // Deleting waits for Slack to settle the post. A cancelled run stops waiting; the post is
  // still deleted once it settles.
  const discard = async (): Promise<void> => {
    await untilAborted(reply.stream.discard(), abortSignal);
  };
  try {
    // The tool's own validation, so both sides agree on what it repairs (such as `"final": null`).
    const input = validateToolInput(toStandardSchema(replyInput), args, REPLY_TOOL_NAME);
    if (input.error) return await discard();
    // The ids the call is recorded under: a durable model step may have them only from its message list.
    const url = sessionLink(requestContext, reply.link, { threadId: reply.threadId, resourceId: reply.resourceId });
    claim = await recordReply(
      { runId: reply.runId, toolCallId, threadId: reply.threadId, resourceId: reply.resourceId },
      reply.memoryStore,
      reply.logger,
      url,
    );
    // Finishing a post the tool can't find recorded would have it post the reply again.
    if (!claim || claim === 'taken') return await discard();
    const suffix = claim.linked ? `\n\n[${reply.link?.label ?? DEFAULT_LINK_LABEL}](${url})` : '';
    // A cancelled run keeps the claim: the post may still land, and the call won't run.
    const finished = await untilAborted(reply.stream.finish(input.data.text, suffix), abortSignal);
    // Slack refused the post, so the tool posts the reply whole.
    if (finished === false) await claim.release();
    // As the tool does, so later replies of this context skip building the link.
    else if (finished && claim.linked) requestContext.set(LINKED_KEY, 'posted' satisfies LinkState);
  } catch (error) {
    if (claim && claim !== 'taken') await claim.release();
    await discard();
    // A fenced-out worker no longer owns the run; another one does and will post.
    if (error instanceof RunFenceConflictError) throw error;
    // A throw here would fail the whole model step.
    reply.logger?.warn('[channels] could not finish a streamed reply; leaving it to the tool', { error });
  }
}

/** Resolves undefined once the run is cancelled, without waiting for `promise`. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const aborted = () => resolve(undefined);
    // Handled in every outcome, so a rejection after the run was cancelled isn't left unhandled.
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
  });
}

const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/** The decoded value of a top-level string field in JSON that may still be cut off mid-string. */
export function partialStringField(json: string, field: string): string | undefined {
  const start = new RegExp(`"${field}"\\s*:\\s*"`).exec(json);
  if (!start) return undefined;
  let out = '';
  for (let i = start.index + start[0].length; i < json.length; i++) {
    const ch = json[i]!;
    if (ch === '"') return out;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = json[i + 1];
    if (next === undefined) return out;
    if (next === 'u') {
      const hex = json.slice(i + 2, i + 6);
      if (hex.length < 4) return out;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
    } else {
      out += ESCAPES[next] ?? next;
      i += 1;
    }
  }
  return out;
}
