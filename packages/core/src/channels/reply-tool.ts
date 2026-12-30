import type { SentMessage } from 'chat';
import { z } from 'zod';

import type { MessageList } from '../agent/message-list';
import type { AgentControllerRequestContext } from '../agent-controller/types';
import type { IMastraLogger } from '../logger/logger';
import { endRunAfterStep } from '../loop/shared/tool-ended-run';
import { parseMemoryRequestContext } from '../memory/types';
import type { OutputResult, Processor, ProcessOutputResultArgs, ProcessOutputStreamArgs } from '../processors';
import { RequestContext } from '../request-context';
import type { MemoryStorage } from '../storage/domains/memory/base';
import { RunFenceConflictError } from '../storage/run-fencing';
import type { ChunkType } from '../stream';
import { createTool } from '../tools';
import type { ToolExecutionContext } from '../tools/types';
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
}

/**
 * The `reply_in_thread` tool. Reply mode adds it to a model step by itself; register
 * it on the agent too when tool steps can run on another process (evented runs on
 * several servers), so that process can rebuild it. Reply mode then uses the agent's.
 * With reply text shown, reply mode leaves it out of the step, since the text already posts.
 */
export function createChannelReplyTool(requestContext: RequestContext, options: ChannelReplyOptions) {
  const { resolveRender } = options;
  return {
    [REPLY_TOOL_NAME]: createTool({
      id: REPLY_TOOL_NAME,
      description:
        'Post a message in this chat thread. Use it for anything the people there should see: a short note that you are starting a longer job, a question you need answered, and the outcome when you finish. Set `final` on the message that ends your turn; nothing more is posted after it. Post when you have something new; do not repeat yourself or post that nothing changed. If a turn on this thread ends with plain text and no final post, that text is posted for you. To stay quiet, do not call it and end your turn with an empty message.',
      inputSchema: replyInput,
      execute: async (input, context) => {
        // A worker rebuilds this tool from a request context without the run's memory thread,
        // so the thread lookup and the session link take the call's own ids.
        const ids = callMemoryIds(requestContext, context);
        const renderContext = ids ? withMemory(requestContext, ids) : requestContext;
        // Built before the claim, which takes the link in the same update. A callback that
        // throws fails the call only once the claim shows it is new: a retry of a call that
        // already posted is still skipped.
        let url: string | undefined;
        let linkError: unknown;
        try {
          url = sessionLink(requestContext, options.link, ids);
        } catch (error) {
          linkError = error;
        }
        // A tool step can run again after its post went out: its worker died, or the
        // step was retried, before the result was saved. Claim the call first so the
        // retry, here or on another process, doesn't post the reply a second time.
        const claim = await claimReply(context, url);
        // A final reply is the answer: once it is out, the run doesn't call the model again. Only
        // in a run the thread started; one from outside it (a web prompt on a linked thread)
        // still answers where it came from.
        const answered = () => {
          const runContext = context?.requestContext ?? requestContext;
          if (input.final && runContext.get('channel')) endRunAfterStep(runContext);
          return { posted: true };
        };
        const toolCallId = context?.agent?.toolCallId;
        if (claim === 'taken') {
          context?.mastra
            ?.getLogger()
            ?.warn('[channels] skipped a reply_in_thread call that an earlier attempt already claimed', {
              runId: context.agent?.runId,
              toolCallId,
            });
          // A retried model step streamed this reply again; the earlier attempt's post is the reply.
          const repeat =
            (toolCallId
              ? takeContextPreview(requestContext, previewKey(context?.agent?.runId, toolCallId))
              : undefined) ?? (await takeStoredPreview(context));
          if (repeat) await deletePreview(await resolveRender(renderContext).catch(() => undefined), repeat);
          return answered();
        }
        // The message ChannelReplyStreamProcessor streamed while the model wrote this call, if any.
        let preview =
          claim?.preview ??
          (toolCallId ? takeContextPreview(requestContext, previewKey(context?.agent?.runId, toolCallId)) : undefined);
        // A claim that could not be written took no preview, and a preview left behind would show next to the reply.
        if (!claim && !preview) preview = await takeStoredPreview(context);
        let link: string | undefined;
        try {
          if (linkError) throw linkError;
          link = claim ? (claim.linked ? url : undefined) : claimLinkInContext(requestContext, url);
          if (link) requestContext.set(LINKED_KEY, 'claimed' satisfies LinkState);
          const suffix = link ? `\n\n[${options.link?.label ?? DEFAULT_LINK_LABEL}](${link})` : '';
          const body = `${input.text}${suffix}`;
          // An edit costs a Slack call and marks the message edited, so only a preview that differs gets one.
          if (preview?.text === body) {
            preview = undefined;
          } else {
            const render = await resolveRender(renderContext);
            if (!render) throw new Error('This session is no longer linked to a chat thread.');
            if (preview) {
              const shown = preview;
              preview = undefined;
              try {
                await render.adapter.editMessage(shown.threadId, shown.id, { markdown: body });
              } catch (error) {
                render.logger?.warn('[channels] could not edit a streamed reply; posting it whole', { error });
                await deletePreview(render, shown);
                await render.chatThread.post({ markdown: body });
              }
            } else {
              await render.chatThread.post({ markdown: body });
            }
          }
        } catch (error) {
          if (link) requestContext.set(LINKED_KEY, undefined satisfies LinkState);
          await claim?.release();
          if (preview) await deletePreview(await resolveRender(renderContext).catch(() => undefined), preview);
          throw error;
        }
        if (link) requestContext.set(LINKED_KEY, 'posted' satisfies LinkState);
        return answered();
      },
    }),
  };
}

/** Thread metadata: the `reply_in_thread` calls that already posted (or started to), newest last. */
const REPLIES_KEY = 'mastra__channelReplies';
/**
 * Thread metadata: the call whose reply carries the session link. Kept for the
 * thread's life, as a thread is new once; outside `REPLIES_KEY`, which drops old calls.
 */
const LINK_KEY = 'mastra__channelThreadLinked';

/**
 * Whether a `reply_in_thread` call holds the session link for this memory
 * thread's channel thread. The claim is taken before the post and released
 * when the post fails, so it is not proof the link reached the channel; it is
 * what the reply tool itself checks before adding the link. A host can mark a
 * later run with `markNewChannelThread` while this is false, so a thread whose
 * first runs failed before replying still gets its link on the first reply.
 */
export function channelThreadLinkClaimed(metadata: Record<string, unknown> | undefined): boolean {
  return !!metadata?.[LINK_KEY];
}
/**
 * Takes the thread's link for a post outside the reply tool, under the same key the tool checks.
 * Undefined when the link is already taken, or the thread isn't stored.
 */
export async function claimThreadLink(
  memoryStore: MemoryStorage,
  { threadId, resourceId }: MemoryIds,
  key: string,
): Promise<{ release(): Promise<void> } | undefined> {
  let claimed = false;
  const thread = await memoryStore.updateThreadMetadata({
    id: threadId,
    resourceId,
    update: latest => {
      claimed = !latest.metadata?.[LINK_KEY];
      return claimed ? { [LINK_KEY]: key } : undefined;
    },
  });
  if (!thread || !claimed) return undefined;
  return {
    release: async () => {
      await memoryStore.updateThreadMetadata({
        id: threadId,
        resourceId,
        update: latest => (latest.metadata?.[LINK_KEY] === key ? { [LINK_KEY]: undefined } : undefined),
      });
    },
  };
}

/** Thread metadata: when the current run's silence started (run start, last reply, or last reminder). */
export const REPLY_CLOCK_KEY = 'mastra__channelReplyClock';
export type ReplyClock = { runId: string; quietSince: number };
const KEPT_REPLIES = 100;
const RELEASE_ATTEMPTS = 3;

/**
 * A streamed post of a `reply_in_thread` call, finished when the model wrote the call. The tool
 * step, on whichever process runs it, adopts it by id, or it is deleted by id.
 */
type ReplyPreview = { id: string; threadId: string; text: string; savedAt: number };
/**
 * Thread metadata: previews waiting for their tool step, by `runId:toolCallId`. Also the request
 * context key of the same previews (in a Map) for a run with no memory thread to keep them in.
 */
const PREVIEWS_KEY = 'mastra__channelReplyPreviews';
/** Previews of other runs beyond this are dropped: a run that died left them behind. */
const KEPT_PREVIEWS = 20;

type MemoryIds = { threadId: string; resourceId?: string };

const previewKey = (runId: string | undefined, toolCallId: string) => `${runId ?? ''}:${toolCallId}`;

function storedPreviews(metadata: Record<string, unknown> | undefined): Record<string, ReplyPreview> {
  const stored = metadata?.[PREVIEWS_KEY];
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, ReplyPreview>) : {};
}

/** The previews without the matching ones, or undefined to remove the key. */
function withoutPreviews(previews: Record<string, ReplyPreview>, match: (key: string) => boolean) {
  const rest = Object.entries(previews).filter(([key]) => !match(key));
  return rest.length ? Object.fromEntries(rest) : undefined;
}

/** Takes the matching previews out of the thread's metadata. */
async function takeStoredPreviews(
  memoryStore: MemoryStorage,
  { threadId, resourceId }: MemoryIds,
  match: (key: string) => boolean,
): Promise<ReplyPreview[]> {
  let taken: ReplyPreview[] = [];
  await memoryStore.updateThreadMetadata({
    id: threadId,
    resourceId,
    update: latest => {
      const previews = storedPreviews(latest.metadata);
      taken = Object.entries(previews)
        .filter(([key]) => match(key))
        .map(([, preview]) => preview);
      return taken.length ? { [PREVIEWS_KEY]: withoutPreviews(previews, match) } : undefined;
    },
  });
  return taken;
}

function contextPreviews(requestContext: RequestContext, create = false): Map<string, ReplyPreview> | undefined {
  const stored = requestContext.get(PREVIEWS_KEY);
  // A request context rebuilt on another process carries this Map serialized as `{}`.
  if (stored instanceof Map) return stored as Map<string, ReplyPreview>;
  if (!create) return undefined;
  const previews = new Map<string, ReplyPreview>();
  requestContext.set(PREVIEWS_KEY, previews);
  return previews;
}

function takeContextPreview(requestContext: RequestContext, key: string): ReplyPreview | undefined {
  const previews = contextPreviews(requestContext);
  const preview = previews?.get(key);
  previews?.delete(key);
  return preview;
}

/** This call's preview from the thread, for a call whose claim could not be written. */
async function takeStoredPreview(context: ToolExecutionContext | undefined): Promise<ReplyPreview | undefined> {
  const { toolCallId, threadId, resourceId, runId } = context?.agent ?? {};
  if (!toolCallId || !threadId) return undefined;
  try {
    const memoryStore = await context?.mastra?.getStorage()?.getStore('memory');
    if (!memoryStore) return undefined;
    const key = previewKey(runId, toolCallId);
    return (await takeStoredPreviews(memoryStore, { threadId, resourceId }, k => k === key))[0];
  } catch (error) {
    context?.mastra?.getLogger()?.warn('[channels] could not read a streamed reply preview', { error });
    return undefined;
  }
}

async function deletePreview(render: ChatChannelRenderContext | undefined, preview: ReplyPreview): Promise<void> {
  try {
    await render?.adapter.deleteMessage(preview.threadId, preview.id);
  } catch (error) {
    render?.logger?.warn('[channels] could not delete a streamed reply preview', { error });
  }
}

/**
 * The run's memory thread. A worker's rebuilt request context has no memory, but its model step
 * has the message list, and a host with an agent controller has the controller's thread.
 */
export function memoryIds(requestContext: RequestContext, messageList: MessageList | undefined): MemoryIds | undefined {
  const memory = parseMemoryRequestContext(requestContext);
  if (memory?.thread?.id) return { threadId: memory.thread.id, resourceId: memory.resourceId };
  const info = messageList?.serialize().memoryInfo;
  if (info?.threadId) return { threadId: info.threadId, resourceId: info.resourceId };
  const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
  return controller?.threadId ? { threadId: controller.threadId, resourceId: controller.resourceId } : undefined;
}

/** The call's memory thread, when the tool's request context has none. */
function callMemoryIds(
  requestContext: RequestContext,
  context: ToolExecutionContext | undefined,
): MemoryIds | undefined {
  const threadId = context?.agent?.threadId;
  if (!threadId || parseMemoryRequestContext(requestContext)?.thread?.id) return undefined;
  return { threadId, resourceId: context?.agent?.resourceId };
}

/** A copy of the request context with the run's memory thread, so a thread lookup by memory finds the chat thread. */
function withMemory(requestContext: RequestContext, ids: MemoryIds): RequestContext {
  if (parseMemoryRequestContext(requestContext)?.thread?.id) return requestContext;
  const copy = new RequestContext(requestContext.entries());
  copy.set('MastraMemory', { thread: { id: ids.threadId }, resourceId: ids.resourceId });
  return copy;
}

/** A run's `reply_in_thread` calls, and those whose result says they posted. */
function replyCalls(steps: OutputResult['steps']): { called: Set<string>; posted: Set<string> } {
  const called = new Set<string>();
  const posted = new Set<string>();
  for (const step of steps) {
    for (const part of step.content ?? []) {
      if (part.type === 'tool-call' && part.toolName === REPLY_TOOL_NAME) called.add(part.toolCallId);
      if (part.type !== 'tool-result' || part.toolName !== REPLY_TOOL_NAME) continue;
      // The result as the model saw it, `{ type: 'json', value }` on every engine.
      const { type, value } = (part.output ?? {}) as { type?: unknown; value?: { posted?: unknown } };
      if (type === 'json' && value?.posted === true) posted.add(part.toolCallId);
    }
  }
  return { called, posted };
}

const callIdOf = (key: string) => key.slice(key.indexOf(':') + 1);
const runIdOf = (key: string) => key.slice(0, key.indexOf(':'));

/**
 * Whether a key belongs to the finished run: one of its calls, or any call of its run id, such as
 * one a retried model step abandoned. Claims and previews are keyed by run, but the run id may not
 * be known here, so it also comes from a claim of one of the run's calls.
 */
function ofRun(calls: Set<string>, runId: string | undefined, claims: string[]): (key: string) => boolean {
  const ours = (key: string) => calls.has(callIdOf(key));
  const claim = claims.find(ours);
  const run = runId ?? (claim === undefined ? undefined : runIdOf(claim));
  return key => ours(key) || (run !== undefined && runIdOf(key) === run);
}

/**
 * Drops a finished run's claims so they don't pile up in thread metadata, and takes the previews
 * its tool steps never adopted. Its tool steps can't run again once the run is over.
 */
async function releaseRunReplies(
  memoryStore: MemoryStorage,
  { threadId, resourceId }: MemoryIds,
  calls: Set<string>,
  runId: string | undefined,
): Promise<Array<[string, ReplyPreview]>> {
  let previews: Array<[string, ReplyPreview]> = [];
  await memoryStore.updateThreadMetadata({
    id: threadId,
    resourceId,
    update: latest => {
      const keys = Array.isArray(latest.metadata?.[REPLIES_KEY]) ? (latest.metadata[REPLIES_KEY] as string[]) : [];
      const ours = (key: string) => calls.has(callIdOf(key));
      const runs = ofRun(calls, runId, keys);
      const stored = storedPreviews(latest.metadata);
      previews = Object.entries(stored).filter(([key]) => runs(key));
      const released = keys.some(ours);
      if (!released && !previews.length) return undefined;
      return {
        ...(released ? { [REPLIES_KEY]: keys.filter(key => !ours(key)) } : {}),
        ...(previews.length ? { [PREVIEWS_KEY]: withoutPreviews(stored, runs) } : {}),
      };
    },
  });
  return previews;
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
 * the store updates metadata atomically (Postgres, LibSQL). It also takes the call's
 * streamed preview, so one attempt adopts it.
 */
async function claimReply(
  context: ToolExecutionContext | undefined,
  url: string | undefined,
): Promise<'taken' | { linked: boolean; preview?: ReplyPreview; release(): Promise<void> } | undefined> {
  const { toolCallId, threadId, resourceId, runId } = context?.agent ?? {};
  const memoryStore = threadId && toolCallId ? await context?.mastra?.getStorage()?.getStore('memory') : undefined;
  if (!memoryStore || !threadId) return undefined;
  const key = previewKey(runId, toolCallId!);
  const claimed = (metadata: Record<string, unknown> | undefined) =>
    Array.isArray(metadata?.[REPLIES_KEY]) ? (metadata[REPLIES_KEY] as string[]) : [];
  let taken = false;
  let linked = false;
  let preview: ReplyPreview | undefined;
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
        const previews = storedPreviews(latest.metadata);
        preview = taken ? undefined : previews[key];
        if (taken) return undefined;
        clock = runId ? { runId, quietSince: Date.now() } : undefined;
        previousClock = latest.metadata?.[REPLY_CLOCK_KEY] as ReplyClock | undefined;
        return {
          [REPLIES_KEY]: [...keys, key].slice(-KEPT_REPLIES),
          ...(linked ? { [LINK_KEY]: key } : {}),
          ...(preview ? { [PREVIEWS_KEY]: withoutPreviews(previews, k => k === key) } : {}),
          // Restarts the reply reminder on every process of the run.
          ...(clock ? { [REPLY_CLOCK_KEY]: clock } : {}),
        };
      },
    });
    if (!thread) return undefined;
  } catch (error) {
    // A fenced-out worker no longer owns the run; another one does and will post.
    if (error instanceof RunFenceConflictError) throw error;
    context?.mastra?.getLogger()?.warn('[channels] could not record a reply; posting it unrecorded', { error });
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
    preview,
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
          context?.mastra
            ?.getLogger()
            ?.error('[channels] could not release a failed reply; a retry of this call will skip it', {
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
  ids?: MemoryIds,
): string | undefined {
  if (!link || !requestContext.get(NEW_CHANNEL_THREAD_KEY) || requestContext.get(LINKED_KEY) === 'posted') {
    return undefined;
  }
  const memory = parseMemoryRequestContext(requestContext);
  const { threadId, resourceId } = ids ?? { threadId: memory?.thread?.id, resourceId: memory?.resourceId };
  return link.link({ requestContext, threadId, resourceId }) || undefined;
}

/** Takes the link for this reply when there is no thread to record it in: once per request context. */
function claimLinkInContext(requestContext: RequestContext, url: string | undefined): string | undefined {
  // Checked again after the claim's await: an overlapping reply may have taken it meanwhile.
  return url && !(requestContext.get(LINKED_KEY) as LinkState) ? url : undefined;
}

interface ReplyStream {
  readonly logger?: IMastraLogger;
  /** Show the text decoded from the args so far. */
  update(text: string): void;
  /** What the post shows. */
  shown(): string;
  /** End the post with what it shows. Resolves undefined if nothing was shown or the post failed. */
  end(): Promise<SentMessage | undefined>;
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

  return {
    logger,
    update(text) {
      const visible = text.trimStart();
      if (!visible.startsWith(sent)) return;
      push(visible.slice(sent.length));
      sent = visible;
    },
    shown: () => sent,
    async end() {
      closed = true;
      wake?.();
      return posted;
    },
  };
}

async function deleteSent(message: SentMessage | undefined, logger: IMastraLogger | undefined): Promise<void> {
  try {
    await message?.delete();
  } catch (error) {
    logger?.warn('[channels] could not delete a streamed reply preview', { error });
  }
}

/** Chunks after which a `reply_in_thread` call has not posted: held, declined, failed, or refused by the tool. */
const NOT_POSTED = new Set<string>(['tool-call-approval', 'tool-output-denied', 'tool-error', 'tool-result']);

/**
 * Streams a `reply_in_thread` call's `text` into the thread while the model is
 * still writing it, so a long reply appears as it is written instead of all at
 * once when the call completes. The post ends when the model has written the call,
 * and its message id is saved for the tool step, which can run on another process:
 * the tool adopts the message, editing it into the validated reply, and a call that
 * never posts has it deleted. Runs whose adapter doesn't stream, or that show reply
 * text, are left alone.
 */
export class ChannelReplyStreamProcessor implements Processor {
  readonly id = 'channel-reply-stream';
  readonly #resolveRender: RenderResolver;
  readonly #postsUnsentAnswer: (requestContext: RequestContext) => boolean;
  readonly #memoryStore: () => Promise<MemoryStorage | undefined>;

  /**
   * @param postsUnsentAnswer Whether a run that ends without replying gets its
   * final text posted: only runs that came in on a channel whose adapter uses `replyMode`.
   * @param memoryStore Where `reply_in_thread` records its calls and streamed previews, cleared when the run ends.
   */
  constructor(
    resolveRender: RenderResolver,
    postsUnsentAnswer: (requestContext: RequestContext) => boolean = () => false,
    memoryStore: () => Promise<MemoryStorage | undefined> = async () => undefined,
  ) {
    this.#resolveRender = resolveRender;
    this.#postsUnsentAnswer = postsUnsentAnswer;
    this.#memoryStore = memoryStore;
  }

  async processOutputStream({
    part,
    state,
    requestContext,
    messageList,
    abortSignal,
  }: ProcessOutputStreamArgs): Promise<ChunkType> {
    if (!requestContext) return part;
    if (part.runId) state.runId ??= part.runId;
    const args = (state.args ??= {}) as Record<string, string>;
    const streams = (state.streams ??= {}) as Record<string, ReplyStream>;
    if (part.type === 'tool-call-input-streaming-start' && part.payload.toolName === REPLY_TOOL_NAME) {
      // Resolve the thread the same way the tool does, so a run started from
      // the web UI or woken by a signal streams too, not only a channel-started one.
      const render = await this.#resolveRender(requestContext);
      // A static adapter (`streaming: false`) posts each reply whole, so the tool does too.
      if (render?.textDisplay !== 'hidden' || !render.streaming?.enabled) return part;
      args[part.payload.toolCallId] = '';
      streams[part.payload.toolCallId] = openReplyStream(render);
    } else if (part.type === 'tool-call-delta' && part.payload.toolCallId in args) {
      const json = (args[part.payload.toolCallId] += part.payload.argsTextDelta);
      const text = partialStringField(json, 'text');
      if (text !== undefined) streams[part.payload.toolCallId]?.update(text);
    } else if (part.type === 'tool-call' && part.payload.toolCallId in streams) {
      const stream = streams[part.payload.toolCallId]!;
      delete args[part.payload.toolCallId];
      delete streams[part.payload.toolCallId];
      await this.#handOff(stream, part, requestContext, messageList, abortSignal);
    } else if (NOT_POSTED.has(part.type)) {
      const { toolCallId, toolName, result } = (
        part as { payload: { toolCallId: string; toolName?: string; result?: unknown } }
      ).payload;
      const posted = part.type === 'tool-result' && (result as { posted?: unknown } | undefined)?.posted === true;
      if (toolName !== REPLY_TOOL_NAME || posted) {
        return part;
      }
      // Runs on the process that ran the tool step, which may not have streamed the call: the
      // saved preview is all there is to go on.
      const open = streams[toolCallId];
      delete args[toolCallId];
      delete streams[toolCallId];
      if (open) await deleteSent(await untilAborted(open.end(), abortSignal), open.logger);
      const key = previewKey(part.runId, toolCallId);
      await this.#discard(candidate => candidate === key, requestContext, messageList);
    } else if (RUN_END.has(part.type)) {
      // A call the model never finished will not run, so its post keeps the text shown so far.
      for (const stream of Object.values(streams)) await untilAborted(stream.end(), abortSignal);
      state.args = {};
      state.streams = {};
      // A run that finished is cleared in processOutputResult, which knows which calls posted.
      if (part.type === 'finish') return part;
      // Previews no tool step adopted: their calls never ran (a step that failed or ran again, a
      // cancelled run). Only this run's, so a nested run's end leaves its parent's alone. A durable
      // run's error chunk carries no run id, so it comes from the run's earlier chunks.
      const prefix = previewKey(part.runId || (state.runId as string | undefined), '');
      await this.#discard(key => key.startsWith(prefix), requestContext, messageList);
    }
    return part;
  }

  /** Ends the post of a call the model has written, and saves it for the call's tool step. */
  async #handOff(
    stream: ReplyStream,
    part: Extract<ChunkType, { type: 'tool-call' }>,
    requestContext: RequestContext,
    messageList: MessageList | undefined,
    abortSignal: AbortSignal | undefined,
  ): Promise<void> {
    const { toolCallId, args } = part.payload;
    const text = (args as { text?: unknown } | undefined)?.text;
    if (typeof text === 'string') stream.update(text);
    const ended = stream.end();
    const message = await untilAborted(ended, abortSignal);
    if (!message) {
      // A cancelled run stops waiting on Slack. Its calls won't run, so the post goes once it settles.
      if (abortSignal?.aborted) void ended.then(sent => deleteSent(sent, stream.logger));
      return;
    }
    const preview: ReplyPreview = {
      id: message.id,
      threadId: message.threadId,
      text: stream.shown().trimEnd(),
      savedAt: Date.now(),
    };
    try {
      await this.#save(previewKey(part.runId, toolCallId), part.runId, preview, requestContext, messageList);
    } catch (error) {
      // The tool would not find this post and would post the reply again.
      await deleteSent(message, stream.logger);
      // A fenced-out worker no longer owns the run; another one does.
      if (error instanceof RunFenceConflictError) throw error;
      // A throw here would fail the whole model step.
      stream.logger?.warn('[channels] could not save a streamed reply; the tool posts it whole', { error });
    }
  }

  /**
   * On the run's memory thread, which every process reads. A run without one keeps it on the
   * request context, so its tool finds it only on this process.
   */
  async #save(
    key: string,
    runId: string | undefined,
    preview: ReplyPreview,
    requestContext: RequestContext,
    messageList: MessageList | undefined,
  ): Promise<void> {
    const ids = memoryIds(requestContext, messageList);
    const memoryStore = ids ? await this.#memoryStore() : undefined;
    if (memoryStore && ids) {
      const ours = previewKey(runId, '');
      const thread = await memoryStore.updateThreadMetadata({
        id: ids.threadId,
        resourceId: ids.resourceId,
        update: latest => {
          const previews = { ...storedPreviews(latest.metadata), [key]: preview };
          // This run's tool steps may still adopt its previews, so only other runs' are dropped.
          // Oldest first by when they were saved: Postgres `jsonb` doesn't keep key order.
          const others = Object.keys(previews)
            .filter(stored => !stored.startsWith(ours))
            .sort((a, b) => (previews[a]!.savedAt ?? 0) - (previews[b]!.savedAt ?? 0));
          const excess = Object.keys(previews).length - KEPT_PREVIEWS;
          for (const stored of others.slice(0, Math.max(0, excess))) delete previews[stored];
          return { [PREVIEWS_KEY]: previews };
        },
      });
      if (thread) return;
    }
    contextPreviews(requestContext, true)!.set(key, preview);
  }

  /** Deletes the matching previews of calls that will not post. */
  async #discard(
    match: (key: string) => boolean,
    requestContext: RequestContext,
    messageList: MessageList | undefined,
  ): Promise<void> {
    try {
      const ids = memoryIds(requestContext, messageList);
      const render = await this.#resolveRender(ids ? withMemory(requestContext, ids) : requestContext);
      // Without the chat thread the record stays for the run's end. A thread that shows reply
      // text, or doesn't stream, never gets a preview.
      if (render?.textDisplay !== 'hidden' || !render.streaming?.enabled) return;
      const previews: ReplyPreview[] = [];
      const inContext = contextPreviews(requestContext);
      for (const [key, preview] of inContext ?? []) {
        if (!match(key)) continue;
        inContext!.delete(key);
        previews.push(preview);
      }
      const memoryStore = ids ? await this.#memoryStore() : undefined;
      if (memoryStore && ids) previews.push(...(await takeStoredPreviews(memoryStore, ids, match)));
      for (const preview of previews) await deletePreview(render, preview);
    } catch (error) {
      if (error instanceof RunFenceConflictError) throw error;
      (await this.#resolveRender(requestContext).catch(() => undefined))?.logger?.warn(
        '[channels] could not delete streamed reply previews',
        { error },
      );
    }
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
  async processOutputResult({ messageList, result, requestContext, state }: ProcessOutputResultArgs) {
    if (!requestContext) return messageList;
    const { called, posted } = replyCalls(result.steps);
    if (result.finishReason !== 'suspended' && called.size) {
      try {
        const runId = state?.runId as string | undefined;
        const ids = memoryIds(requestContext, messageList);
        const taken: Array<[string, ReplyPreview]> = [];
        const inContext = contextPreviews(requestContext);
        const runs = ofRun(called, runId, [...(inContext?.keys() ?? [])]);
        for (const [key, preview] of inContext ?? []) {
          if (!runs(key)) continue;
          inContext!.delete(key);
          taken.push([key, preview]);
        }
        const memoryStore = ids ? await this.#memoryStore() : undefined;
        if (memoryStore && ids) taken.push(...(await releaseRunReplies(memoryStore, ids, called, runId)));
        // A store without atomic metadata updates can bring a record back after its tool adopted the
        // message, so the record goes and the message stays.
        const unposted = taken.filter(([key]) => !posted.has(callIdOf(key)));
        if (unposted.length) {
          const render = await this.#resolveRender(ids ? withMemory(requestContext, ids) : requestContext);
          for (const [, preview] of unposted) await deletePreview(render, preview);
        }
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
